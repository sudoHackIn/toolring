# Kubernetes tools for Toolring

`@sudohackin/toolring-k8s` uses a trusted kubeconfig to connect directly to the
Kubernetes API through `@kubernetes/client-node`. This package requires Node.js
22.19 or later and uses the credentials for the selected context. A
non-interactive `exec` credential plugin must be available in the Toolring
process environment.

```yaml
connections:
  k8s_read:
    module: k8s
    kubeconfig: /path/to/staging.kubeconfig
    context: staging
    namespace: monitoring
tools:
  - name: k8s_get_pod
    description: Read a pod by name, including its spec and status
    call: k8s.get_pod
    connection: k8s_read
    params:
      - { name: name, required: true }
```

All three settings are optional.

| Setting | Default |
| --- | --- |
| `kubeconfig` | The single file in `KUBECONFIG`, or `~/.kube/config`. Set an explicit path when `KUBECONFIG` lists multiple files. Relative paths resolve from Toolring's working directory. |
| `context` | The file's `current-context`. |
| `namespace` | The selected context's namespace, or `default` if it has none. |

The connection exposes typed `CoreV1Api` and `AppsV1Api` clients as
`connection.core` and `connection.apps`, with the resolved namespace as
`connection.namespace`. Kubernetes enforces the selected user's permissions.

## Published tools

The [example profile](profile.yaml) publishes read-only tools through
named TypeScript exports. Choose the connection's context and namespace in the
profile to scope these tools.

| Tools | Result |
| --- | --- |
| `k8s_list_pods`, `k8s_list_deployments`, `k8s_list_services`, `k8s_list_events` | A Kubernetes list object with `items` and list metadata. Supports `labelSelector`, `fieldSelector`, and `limit` (default 50). Pass `metadata.continue` back as `continueToken` with the same filters and limit to request the next page. |
| `k8s_get_pod`, `k8s_get_deployment`, `k8s_get_service` | The named Kubernetes resource, including its spec and status. |
| `k8s_get_pod_logs` | Container logs as text. Supports `container`, `tailLines` (default 100), `sinceSeconds`, `limitBytes`, `previous`, and `timestamps`. Requests up to 64 KiB from the server. |
| `k8s_get_object`, `k8s_list_objects` | Read or list any namespaced kind served by the cluster, including custom resources. Use `apiVersion` and `kind` from the manifest, plus `name` for a single object. Lists accept the same filters and pagination as the dedicated tools. |

From a built checkout:

```sh
node dist/index.js validate modules/k8s/profile.yaml --registry modules/k8s/registry.mjs
node dist/index.js serve modules/k8s/profile.yaml --registry modules/k8s/registry.mjs
node dist/index.js call modules/k8s/profile.yaml k8s_list_pods '{"labelSelector":"app=checkout"}' --registry modules/k8s/registry.mjs
```

For an Istio `VirtualService` in the connection namespace:

```sh
node dist/index.js call modules/k8s/profile.yaml k8s_get_object '{"apiVersion":"networking.istio.io/v1","kind":"VirtualService","name":"reviews-route"}' --registry modules/k8s/registry.mjs
node dist/index.js call modules/k8s/profile.yaml k8s_list_objects '{"apiVersion":"networking.istio.io/v1","kind":"VirtualService"}' --registry modules/k8s/registry.mjs
```

Use a version served by your cluster. The generic tools use API discovery and
the kubeconfig identity's `get` or `list` permissions for the selected resource.

## Run kubectl syntax through Toolring

The `kubectl` command adapter turns the argument vector into a published
operation on the selected connection. Explicit `-n`, `--context` and
`--kubeconfig` must match that connection. The same command syntax works in
`run_bash` and after `toolring call kubectl`.

```sh
toolring call kubectl get po -l 'app in (api,web)' --field-selector=status.phase=Running -o json
toolring call kubectl get vs/reviews-route -o json
toolring call kubectl logs pod/api -c worker --since=10m --tail=100 --timestamps
```

`get` accepts one resource type and optionally one name, with aliases for
pods, services, deployments, events, ConfigMaps, Ingresses and Istio
VirtualServices (`networking.istio.io/v1`). It returns JSON and reads one
page for collections. `logs` reads a bounded snapshot for one pod and optional
container, with `--tail`, `--since`, `--limit-bytes`, `--previous` and
`--timestamps`. Unsupported invocations, including watch, follow, multiple
resources and all namespaces, produce an error before dispatch.

The registry also exposes these operations and their parameters through
`toolring_catalog` under the `k8s` module. TypeScript consumers can import
`connection` and the named operations from `@sudohackin/toolring-k8s`.

## Restrict writes by resource name

The [write policy profile](../../examples/kubectl-policies.yaml) publishes
`patch_deployment` and `patch_configmap` on a connection pinned to the staging
context and mobile namespace. Both operations accept a named target and a JSON
merge patch. The [JavaScript validator](../../examples/k8s-write-policy.mjs)
checks the operation name, connection alias and target name before dispatch.
Edit its target map to allow your own Deployment and ConfigMap. The example
permits any merge patch the API server accepts for those two objects.

From a built checkout, preview a request with:

```sh
node bin/toolring.js --dry-run -f examples/kubectl-policies.yaml call kubectl patch deployment/api --type=merge -p '{"spec":{"replicas":2}}'
```

## Kubernetes API for custom policies

Import `kubernetesApi` from `@sudohackin/toolring-k8s` and call
`kubernetesApi(await getClient())` inside your validator. The resulting API uses
the namespace and credentials of the bound connection.

- `get({ apiVersion, kind, name })` reads a built-in or custom resource.
- `list({ apiVersion, kind, labelSelector, fieldSelector, limit, continueToken })`
  reads one page. Only the version and kind are required.
- `controllerOf(object)` follows one controlling owner reference in that
  namespace and verifies its UID. It returns the object or `undefined` for a
  missing reference or identity mismatch. Kubernetes API errors propagate.

The policy selects which resources to read, how many ownership links to follow
and what verdict to return. See `podOfApi` in the example policy.

Live validators can read the cluster during dry runs and pipeline preflight.
The ownership lookup and the subsequent Kubernetes operation are separate API
requests. A policy decision is a snapshot of ownership at validation time.
