import type { CommandAdapter, ModuleCommandAdapter } from "@sudohackin/toolring-mcp/module";
import { resolve } from "node:path";
import { z } from "zod";
import { parseMergePatch } from "./merge-patch.js";

const binding = z.object({ kubeconfig: z.string(), context: z.string(), namespace: z.string() });
type Binding = z.infer<typeof binding>;

const resources = {
  pod: "pod", pods: "pod", po: "pod",
  service: "service", services: "service", svc: "service",
  deployment: "deployment", deployments: "deployment", deploy: "deployment",
  event: "event", events: "event", ev: "event",
  configmap: "configmap", configmaps: "configmap", cm: "configmap",
  ingress: "ingress", ingresses: "ingress", ing: "ingress",
  virtualservice: "virtualservice", virtualservices: "virtualservice", vs: "virtualservice",
} as const;
type Resource = typeof resources[keyof typeof resources];

const objectTypes = {
  event: { apiVersion: "v1", kind: "Event" },
  configmap: { apiVersion: "v1", kind: "ConfigMap" },
  ingress: { apiVersion: "networking.k8s.io/v1", kind: "Ingress" },
  virtualservice: { apiVersion: "networking.istio.io/v1", kind: "VirtualService" },
} as const;

export interface KubectlGetCommand {
  verb: "get";
  resource: Resource;
  name?: string;
  output?: "json" | "name" | "wide";
  labelSelector?: string;
  fieldSelector?: string;
  explicit: Partial<Binding>;
}

export interface KubectlLogsCommand {
  verb: "logs";
  name: string;
  container?: string;
  tailLines?: number;
  limitBytes?: number;
  sinceSeconds?: number;
  previous?: boolean;
  timestamps?: boolean;
  explicit: Partial<Binding>;
}

interface KubectlPatchCommand {
  verb: "patch";
  resource: "deployment" | "configmap";
  name: string;
  patch: string;
  explicit: Partial<Binding>;
}

export type KubectlCommand = KubectlGetCommand | KubectlLogsCommand | KubectlPatchCommand;
export type BoundKubectlGet = KubectlGetCommand & Binding;
export type BoundKubectlCommand = KubectlCommand & Binding;

const valueFlags = {
  "--kubeconfig": "kubeconfig", "--context": "context",
  "--namespace": "namespace", "-n": "namespace",
  "--output": "output", "-o": "output",
  "--selector": "labelSelector", "-l": "labelSelector",
  "--field-selector": "fieldSelector",
  "--container": "container", "-c": "container", "--patch": "patch", "--type": "type",
  "--tail": "tail", "--limit-bytes": "limitBytes", "--since": "since",
} as const;
const booleanFlags = { "--previous": "previous", "-p": "previous", "--timestamps": "timestamps" } as const;
type ValueFlag = typeof valueFlags[keyof typeof valueFlags];
type BooleanFlag = typeof booleanFlags[keyof typeof booleanFlags];
type Values = Partial<Record<ValueFlag | BooleanFlag, string>>;

const commandFlags: Record<string, readonly string[]> = {
  get: ["output", "labelSelector", "fieldSelector"],
  logs: ["container", "tail", "limitBytes", "since", "previous", "timestamps"],
  patch: ["patch", "type"],
};

function parseArgv(argv: readonly string[]) {
  const words: string[] = [];
  const values: Values = {};
  const localFlags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-")) {
      words.push(token);
      continue;
    }

    const equals = token.indexOf("=");
    const flag = /^-[nolc][^=]/.test(token) ? token.slice(0, 2) : equals < 0 ? token : token.slice(0, equals);
    const inline = token === flag ? undefined : token.slice(flag.length + (token[flag.length] === "=" ? 1 : 0));
    const option = words[0] === "patch" && flag === "-p" ? "--patch" : flag;
    const boolean = Object.hasOwn(booleanFlags, option);
    const key = boolean ? booleanFlags[option as keyof typeof booleanFlags] : valueFlags[option as keyof typeof valueFlags];
    const command = words[0] ? `kubectl ${words[0]}` : "kubectl";
    if (!key || (!boolean && !Object.hasOwn(valueFlags, option))) {
      throw new Error(`${command}: unsupported flag ${JSON.stringify(flag)} (argument ${i + 1}).`);
    }
    if (values[key] !== undefined) throw new Error(`${command}: duplicate flag ${flag}. Specify it once.`);
    const value = inline ?? (boolean ? "true" : argv[++i]);
    if (value === undefined || (inline === undefined && value.startsWith("-") && key !== "tail") ||
      (value === "" && key !== "labelSelector" && key !== "fieldSelector")) {
      throw new Error(`${command}: ${flag} requires a value.`);
    }
    if (boolean && value !== "true" && value !== "false") {
      throw new Error(`${command}: ${flag} expects true or false, received ${JSON.stringify(value)}.`);
    }
    if (value.startsWith("-") && !(key === "tail" && /^-\d+$/.test(value))) {
      throw new Error(`${command}: ${flag} expects a value before the next option.`);
    }
    values[key] = value;
    if (key !== "context" && key !== "kubeconfig" && key !== "namespace") localFlags.set(key, flag);
  }
  const verb = words[0];
  if (Object.hasOwn(commandFlags, verb)) {
    for (const [key, flag] of localFlags) {
      if (!commandFlags[verb].includes(key)) throw new Error(`kubectl ${verb}: unsupported flag ${flag} for this command.`);
    }
  }
  return { words, values };
}

function checkedName(name: string | undefined, label = "resource name") {
  if (!name || name.length > 253 ||
    !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/.test(name)) {
    throw new Error(name ? `Invalid Kubernetes ${label} ${JSON.stringify(name)}. Use lowercase DNS labels separated by dots (253 characters maximum).` : `Missing Kubernetes ${label}.`);
  }
  return name;
}

function parseGet(words: string[], values: Values, explicit: Partial<Binding>): KubectlGetCommand {
  const { output, labelSelector, fieldSelector } = values;
  const [resourceToken, operand] = words;
  const [resource, attachedName, ...extra] = (resourceToken ?? "").split("/");
  const resourceAlias = resource === "virtualservices.networking.istio.io" ? "virtualservices" : resource;
  if (!resourceToken) throw new Error("kubectl get requires a resource. Expected RESOURCE [NAME] or RESOURCE/NAME.");
  if (!Object.hasOwn(resources, resourceAlias)) {
    throw new Error(`kubectl get: unsupported resource ${JSON.stringify(resource)}. Supported: ${[...new Set(Object.values(resources))].join(", ")}.`);
  }
  if (extra.length) throw new Error(`kubectl get: invalid target ${JSON.stringify(resourceToken)}. Expected RESOURCE/NAME.`);
  const unexpected = attachedName === undefined ? words[2] : operand;
  if (unexpected !== undefined) throw new Error(`kubectl get: unexpected operand ${JSON.stringify(unexpected)}. Supply one target per call.`);
  const target = attachedName ?? operand;
  const name = target === undefined ? undefined : checkedName(target);
  if (name && (labelSelector || fieldSelector)) throw new Error("kubectl get selectors require a collection.");
  if (output !== undefined && output !== "json" && output !== "name" && output !== "wide") {
    throw new Error(`kubectl get: unsupported --output value ${JSON.stringify(output)}. Use -o json for the module backend.`);
  }
  return { verb: "get", resource: resources[resourceAlias as keyof typeof resources], name, output, labelSelector, fieldSelector, explicit };
}

function logInteger(value: string | undefined, flag: string, min: number, max: number) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`kubectl ${flag} must be an integer between ${min} and ${max}, received ${JSON.stringify(value)}.`);
  }
  return number;
}

function durationSeconds(value: string | undefined) {
  if (value === undefined || value === "0") return undefined;
  if (!/^(?:\d+(?:\.\d+)?[hms])+$/.test(value)) throw new Error(`kubectl logs: invalid --since value ${JSON.stringify(value)}. Expected a duration such as 30s, 10m or 1h30m.`);
  const total = [...value.matchAll(/(\d+(?:\.\d+)?)([hms])/g)]
    .reduce((seconds, [, amount, unit]) => seconds + Number(amount) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1), 0);
  const seconds = Math.ceil(total);
  if (!Number.isSafeInteger(seconds) || seconds > 2_147_483_647) throw new Error("kubectl --since is too large.");
  return seconds || undefined;
}

function parseLogs(words: string[], values: Values, explicit: Partial<Binding>): KubectlLogsCommand {
  const [target, positionalContainer] = words;
  const parts = (target ?? "").split("/");
  if (words.length > 2) throw new Error(`kubectl logs: unexpected operand ${JSON.stringify(words[2])}. Expected POD [CONTAINER].`);
  if (parts.length > 2 || (parts.length === 2 && !["pod", "pods", "po"].includes(parts[0]))) {
    throw new Error(`kubectl logs: unsupported target ${JSON.stringify(target)}. Expected POD or pod/POD.`);
  }
  if (positionalContainer && values.container !== undefined) throw new Error("Duplicate kubectl logs container.");
  const container = values.container ?? positionalContainer;
  return {
    verb: "logs",
    name: checkedName(parts.at(-1), "pod name"),
    container: container === undefined ? undefined : checkedName(container, "container name"),
    tailLines: logInteger(values.tail, "--tail", -1, 1000),
    limitBytes: logInteger(values.limitBytes, "--limit-bytes", 0, 65_536),
    sinceSeconds: durationSeconds(values.since),
    previous: values.previous === undefined ? undefined : values.previous === "true",
    timestamps: values.timestamps === undefined ? undefined : values.timestamps === "true",
    explicit,
  };
}

const kubectl: ModuleCommandAdapter<KubectlCommand, BoundKubectlCommand> & CommandAdapter<KubectlCommand, BoundKubectlCommand> = {
  requiresConnection: true,
  parse({ argv }) {
    const { words: [verb, ...words], values } = parseArgv(argv);
    const { kubeconfig, context, namespace } = values;
    const explicit = { kubeconfig, context, namespace };
    if (verb === "patch") {
      const { type, patch } = values;
      if (type !== "merge") throw new Error(`kubectl patch requires --type=merge. Received ${type === undefined ? "no --type option" : JSON.stringify(type)}.`);
      if (!patch) throw new Error("kubectl patch requires --patch JSON or -p JSON.");
      const [typeName, attached, ...extra] = (words[0] ?? "").split("/");
      const resource = resources[typeName as keyof typeof resources];
      if ((resource !== "deployment" && resource !== "configmap") || extra.length ||
        words.length !== (attached === undefined ? 2 : 1)) {
        throw new Error(`kubectl patch: expected one deployment/NAME or configmap/NAME. Received operands ${JSON.stringify(words)}.`);
      }
      parseMergePatch(patch);
      return { verb, resource, name: checkedName(attached ?? words[1]), patch, explicit };
    }
    if (verb === "get") return parseGet(words, values, explicit);
    if (verb === "logs") return parseLogs(words, values, explicit);
    throw new Error(`kubectl: ${verb ? "unsupported command " + JSON.stringify(verb) : "missing command"}. Expected get, logs or patch.`);
  },
  bind(parsed, settings) {
    const bound = binding.parse(settings);
    for (const key of Object.keys(bound) as (keyof Binding)[]) {
      const value = parsed.explicit[key];
      if (value !== undefined && (key === "kubeconfig" ? resolve(value) : value) !== bound[key]) {
        throw new Error(`kubectl ${key} conflicts with the bound connection (expected ${bound[key]}).`);
      }
    }
    return { ...parsed, ...bound };
  },
  operation(command) {
    if (command.verb === "patch") return { call: "patch_" + command.resource, args: { name: command.name, patch: command.patch } };
    if (command.verb === "logs") {
      const { name, container, tailLines = -1, limitBytes, sinceSeconds, previous, timestamps } = command;
      return { call: "get_pod_logs", args: defined({ name, container, tailLines, limitBytes, sinceSeconds, previous, timestamps }) };
    }
    if (command.output && command.output !== "json") throw new Error(`kubectl get: -o ${command.output} is unsupported by the module backend. Use -o json.`);
    const { name, resource, labelSelector, fieldSelector } = command;
    const args = name ? { name } : defined({ labelSelector, fieldSelector });
    if (resource === "pod" || resource === "service" || resource === "deployment") {
      return { call: name ? `get_${resource}` : `list_${resource}s`, args };
    }
    if (resource === "event" && !name) return { call: "list_events", args };
    return { call: name ? "get_object" : "list_objects", args: { ...objectTypes[resource], ...args } };
  },
  transform(command, backend) {
    if (backend === "module") return { kind: "module", ...this.operation(command) };
    if (command.verb === "patch") throw new Error("Kubernetes writes require the module backend and its operation policy.");
    const argv = ["--kubeconfig", command.kubeconfig, "--context", command.context, "--namespace", command.namespace, command.verb];
    if (command.verb === "logs") {
      argv.push(command.name);
      if (command.container) argv.push("-c", command.container);
      if (command.tailLines !== undefined) argv.push(`--tail=${command.tailLines}`);
      if (command.limitBytes !== undefined) argv.push(`--limit-bytes=${command.limitBytes}`);
      if (command.sinceSeconds !== undefined) argv.push(`--since=${command.sinceSeconds}s`);
      if (command.previous !== undefined) argv.push(`--previous=${command.previous}`);
      if (command.timestamps !== undefined) argv.push(`--timestamps=${command.timestamps}`);
    } else {
      argv.push(command.resource === "virtualservice" ? "virtualservices.networking.istio.io" : command.resource);
      if (command.name) argv.push(command.name);
      if (command.output) argv.push("-o", command.output);
      if (command.labelSelector !== undefined) argv.push(`--selector=${command.labelSelector}`);
      if (command.fieldSelector !== undefined) argv.push(`--field-selector=${command.fieldSelector}`);
    }
    return { kind: "process", argv };
  },
};

function defined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}

export const commandAdapters = { kubectl };
