import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { commandAdapters } from "../dist/kubectl.js";

const settings = { kubeconfig: resolve("staging.yaml"), context: "staging", namespace: "mobile" };
const adapter = commandAdapters.kubectl;
const bind = (...argv) => adapter.bind(adapter.parse({ command: "kubectl", argv }), settings);

test("resolve implicit and matching Kubernetes targets, and dispatch the validated get", () => {
  const command = bind("get", "po/api", "-o", "json");
  assert.equal(command.namespace, "mobile");
  assert.deepEqual(adapter.transform(command, "module"), { kind: "module", call: "get_pod", args: { name: "api" } });
  assert.deepEqual(adapter.transform(command, "process").argv, [
    "--kubeconfig", settings.kubeconfig, "--context", "staging", "--namespace", "mobile", "get", "pod", "api", "-o", "json",
  ]);
  assert.deepEqual(adapter.transform(bind("--context=staging", "get", "deployments", "-n", "mobile"), "module"),
    { kind: "module", call: "list_deployments", args: {} });
});

test("reject conflicting, duplicate or unsupported kubectl selectors before dispatch", () => {
  for (const args of [["-n", "prod"], ["--context=prod"], ["--kubeconfig=other"], ["--all-namespaces"],
    ["-n", "mobile", "--namespace=mobile"], ["--output"], ["--output", "template"], ["--unknown"]]) {
    assert.throws(() => bind("get", "pods", ...args));
  }
  assert.throws(() => bind("get", "nodes"));
  assert.throws(() => adapter.transform(bind("get", "pods", "-o", "wide"), "module"));
});

test("translate collection selectors and Istio resource aliases into typed operations", () => {
  assert.deepEqual(adapter.operation(bind("-n=mobile", "get", "pods", "-lapp in (api,web)", "--field-selector", "status.phase=Running", "-o=json")), {
    call: "list_pods",
    args: { labelSelector: "app in (api,web)", fieldSelector: "status.phase=Running" },
  });
  assert.deepEqual(adapter.operation(bind("get", "vs/reviews-route")), {
    call: "get_object",
    args: { apiVersion: "networking.istio.io/v1", kind: "VirtualService", name: "reviews-route" },
  });
  assert.deepEqual(adapter.operation(bind("get", "virtualservices.networking.istio.io", "-l", "app=reviews")), {
    call: "list_objects",
    args: { apiVersion: "networking.istio.io/v1", kind: "VirtualService", labelSelector: "app=reviews" },
  });
  assert.throws(() => bind("get", "pod/api", "-lapp=web"), /require a collection/);
  assert.throws(() => bind("get", "pods", "-lapp=api", "--selector=app=web"), /duplicate/);
});

test("translate pod logs options, including explicit false and a relative time", () => {
  assert.deepEqual(adapter.operation(bind("logs", "pod/api", "-cworker", "--since=1m30s",
    "--tail", "-1", "--limit-bytes=2048", "-p=false", "--timestamps")), {
    call: "get_pod_logs",
    args: { name: "api", container: "worker", sinceSeconds: 90, tailLines: -1, limitBytes: 2048, previous: false, timestamps: true },
  });
  assert.deepEqual(adapter.operation(bind("logs", "api", "--tail=0")), {
    call: "get_pod_logs", args: { name: "api", tailLines: 0 },
  });
  for (const args of [["logs", "deploy/api"], ["logs", "pod/api", "-f"], ["logs", "api", "--since", "later"],
    ["logs", "api", "worker", "-c", "sidecar"], ["logs", "api", "--tail=1001"], ["get", "pods", "--previous"]]) {
    assert.throws(() => bind(...args));
  }
});

const [major, minor] = process.versions.node.split(".").map(Number);
test("CLI dry-run selects the published Kubernetes tool and rejects the wrong cluster", {
  skip: major < 22 || (major === 22 && minor < 19), // Kubernetes SDK engine requirement
}, () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const run = (...argv) => spawnSync(process.execPath, [
    "bin/toolring.js", "--dry-run", "-f", "examples/kubectl-read.yaml", "--registry", "modules/k8s/registry.mjs",
    "call", "kubectl", ...argv,
  ], { cwd: root, encoding: "utf8" });
  const accepted = run("get", "pod/api", "-nmobile", "-ojson");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /k8s.get_pod.*connection "mobile"/);
  const explicit = run("--", "get", "pod/api", "-nmobile", "-ojson");
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stdout, accepted.stdout);
  const filtered = run("get", "po", "-l", "app in (api,web)", "--field-selector=status.phase=Running");
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /k8s.list_pods.*connection "mobile"/);
  const denied = run("--context", "prod", "get", "pods");
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, "");
  assert.match(denied.stderr, /context conflicts/);
});

test("write policy restricts the actual Deployment and ConfigMap patch targets", {
  skip: major < 22 || (major === 22 && minor < 19),
}, async t => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const dir = await mkdtemp(resolve(tmpdir(), "k8s-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push([req.method, req.url, req.headers["content-type"], JSON.parse(Buffer.concat(chunks).toString())]);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const kubeconfig = resolve(dir, "config");
  await writeFile(kubeconfig, JSON.stringify({
    clusters: [{ name: "local", cluster: { server: "http://127.0.0.1:" + server.address().port, "insecure-skip-tls-verify": true } }],
    contexts: [{ name: "staging", context: { cluster: "local", user: "fixture" } }],
    users: [{ name: "fixture", user: {} }],
    "current-context": "staging",
  }));
  const run = (...argv) => promisify(execFile)(process.execPath, [
    "bin/toolring.js", "-f", "examples/kubectl-policies.yaml", "call", ...argv,
  ], { cwd: root, env: { ...process.env, KUBECONFIG: kubeconfig } });
  const patch = ["--type=merge", "-p", '{"spec":{"replicas":2}}'];
  await run("kubectl", "patch", "deploy/api", ...patch);
  await run("patch_configmap", "name=api-settings", 'patch={"data":{"mode":"live"}}');
  await assert.rejects(run("kubectl", "patch", "cm/api", ...patch), /outside the configured/);
  await assert.rejects(run("patch_deployment", "name=api-settings", "patch={}"), /outside the configured/);
  await assert.rejects(run("kubectl", "-nother", "patch", "deploy/api", ...patch), /namespace conflicts/);
  assert.deepEqual(requests, [
    ["PATCH", "/apis/apps/v1/namespaces/mobile/deployments/api", "application/merge-patch+json", { spec: { replicas: 2 } }],
    ["PATCH", "/api/v1/namespaces/mobile/configmaps/api-settings", "application/merge-patch+json", { data: { mode: "live" } }],
  ]);
});

test("kubectl parse errors identify the unsupported syntax or missing input", () => {
  for (const [argv, message] of [
    [[], /missing command.*get, logs or patch/],
    [["describe", "pod"], /unsupported command "describe"/],
    [["get", "jobs"], /unsupported resource "jobs".*Supported/],
    [["get", "pods/a", "b"], /unexpected operand "b"/],
    [["get", "pods", "--watch"], /kubectl get: unsupported flag "--watch" \(argument 3\)/],
    [["get", "pods", "--since", "30s"], /kubectl get: unsupported flag --since/],
    [["get", "pods", "-n"], /-n requires a value/],
    [["logs", "api", "--timestamps=maybe"], /--timestamps expects true or false/],
    [["logs", "api", "--tail=oops"], /--tail.*integer.*"oops"/],
    [["patch", "cm/api", "--type=json", "-p", "[]"], /--type=merge.*"json"/],
    [["patch", "cm/api", "--type=merge", "-p", "{"], /Invalid JSON in patch/],
  ]) assert.throws(() => adapter.parse({ command: "kubectl", argv }), message);
});

test("custom policy checks controller identities through the operation connection", { skip: major < 22 || (major === 22 && minor < 19) }, async () => {
  const { podOfApi } = await import("../../../examples/k8s-write-policy.mjs");
  const ref = (kind, name, uid) => ({ controller: true, apiVersion: "apps/v1", kind, name, uid });
  const rs = ref("ReplicaSet", "api-abcdef", "uid-rs");
  const deployment = ref("Deployment", "api", "uid-api");
  const metadata = { uid: deployment.uid };
  const client = {
    namespace: "mobile",
    objects: () => ({
      async read({ apiVersion, kind, metadata: target }) {
        assert.equal(target.namespace, "mobile");
        const meta = kind === "Pod" ? { ownerReferences: [rs] }
          : kind === "ReplicaSet" ? { uid: "uid-rs", ownerReferences: [deployment] } : metadata;
        return { apiVersion, kind, metadata: { ...target, ...meta } };
      },
    }),
  };
  const review = () => podOfApi({ connection: "mobile", args: { name: "pod-x" } }, { getClient: async () => client });
  assert.equal((await review()).action, "allow");
  metadata.uid = "replacement";
  assert.equal((await review()).action, "deny");
  metadata.uid = deployment.uid;
  deployment.name = "other";
  assert.equal((await review()).action, "deny");
  client.objects = () => { throw new Error("Forbidden"); };
  await assert.rejects(review, /Forbidden/);
});

test("policy API lists arbitrary namespaced kinds with selectors and continuation", {
  skip: major < 22 || (major === 22 && minor < 19),
}, async () => {
  const { kubernetesApi } = await import("@sudohackin/toolring-k8s");
  const api = kubernetesApi({
    namespace: "mobile",
    objects: () => ({
      async list(version, kind, namespace, _pretty, _exact, _export, fields, labels, limit, cursor) {
        assert.deepEqual([version, kind, namespace, fields, labels, limit, cursor],
          ["example.io/v1", "Widget", "mobile", undefined, "team=mobile", 5, "first"]);
        return { items: [], metadata: { continue: "next" } };
      },
    }),
  });
  const page = await api.list({ apiVersion: "example.io/v1", kind: "Widget", labelSelector: "team=mobile", limit: 5, continueToken: "first" });
  assert.equal(page.metadata.continue, "next");
});
