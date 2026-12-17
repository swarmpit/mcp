import { isAlias, isMap, isScalar, parse, parseDocument, Scalar } from "yaml";
import { SwarmpitApiError } from "./client.js";
import type { SwarmpitService } from "./types.js";

const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export function isValidTag(tag: string): boolean {
  return TAG.test(tag);
}

export function splitImage(ref: string): { repo: string; tag?: string; digest?: string } {
  const at = ref.indexOf("@");
  const name = at === -1 ? ref : ref.slice(0, at);
  const digest = at === -1 ? undefined : ref.slice(at + 1);
  const colon = name.lastIndexOf(":");
  if (colon > name.lastIndexOf("/")) {
    return { repo: name.slice(0, colon), tag: name.slice(colon + 1), ...(digest ? { digest } : {}) };
  }
  return { repo: name, ...(digest ? { digest } : {}) };
}

export function normalizeImage(ref: string): string {
  const { repo, tag } = splitImage(ref.trim());
  const name = repo.replace(/^(index\.)?docker\.io\//, "").replace(/^library\//, "");
  return `${name}:${tag || "latest"}`;
}

export async function storedStackFile(
  getStackFile: (name: string) => Promise<{ compose: string }>,
  stack: string
): Promise<string | undefined> {
  try {
    const { compose } = await getStackFile(stack);
    return compose || undefined;
  } catch (e) {
    // swarmpit answers a missing stackfile with 400 "Stackfile not found"
    if (e instanceof SwarmpitApiError && (e.status === 404 || e.status === 400) && /not found/i.test(e.body)) {
      return undefined;
    }
    throw e;
  }
}

export function stackServiceKey(
  services: Record<string, unknown> | undefined,
  stack: string,
  service: string
): string | undefined {
  if (!services) return undefined;
  if (Object.hasOwn(services, service)) return service;
  const prefix = `${stack}_`;
  if (service.startsWith(prefix) && Object.hasOwn(services, service.slice(prefix.length))) {
    return service.slice(prefix.length);
  }
  return undefined;
}

function composeServices(compose: string): Record<string, Record<string, unknown>> {
  const doc = parse(compose, { merge: true, logLevel: "error" }) as Record<string, unknown> | null;
  const services = doc?.services;
  return services && typeof services === "object" ? (services as Record<string, Record<string, unknown>>) : {};
}

export function stackFileImage(compose: string, stack: string, service: string): { key: string; image: string } | undefined {
  const services = composeServices(compose);
  const key = stackServiceKey(services, stack, service);
  if (!key) return undefined;
  const image = services[key]?.image;
  if (typeof image !== "string" || image.includes("${")) return undefined;
  return { key, image };
}

export interface ImagePatch {
  compose: string;
  key: string;
  from: string;
  to: string;
}

export function patchServiceImage(compose: string, stack: string, service: string, tag: string): ImagePatch {
  if (!isValidTag(tag)) throw new Error(`Invalid image tag "${tag}"`);

  const doc = parseDocument(compose, { logLevel: "error" });
  if (doc.errors.length) throw new Error(`Stored stack file is not valid YAML (${doc.errors[0].code})`);

  const servicesNode = doc.get("services", true);
  if (!isMap(servicesNode)) throw new Error("Stored stack file has no services map");
  const services = Object.fromEntries(
    servicesNode.items.map((item) => [isScalar(item.key) ? String(item.key.value) : "", true])
  );
  const key = stackServiceKey(services, stack, service);
  if (!key) {
    throw new Error(
      `Service "${service}" is not in the stack file of "${stack}". Services: ${Object.keys(services).join(", ")}`
    );
  }

  const node = doc.getIn(["services", key, "image"], true);
  if (node === undefined) {
    throw new Error(`"${key}" has no image: of its own in the stack file (merge key or build-only?) — edit it with update_stack`);
  }
  if (isAlias(node)) throw new Error(`"${key}" image is a YAML alias — edit it with update_stack`);
  if (!isScalar(node) || typeof node.value !== "string" || !node.range) {
    throw new Error(`"${key}" image is not a plain string in the stack file`);
  }
  const from = node.value;
  if (from.includes("${")) {
    throw new Error(`"${key}" image uses variable interpolation (${from}) — edit it with update_stack`);
  }

  const to = `${splitImage(from).repo}:${tag}`;
  let literal: string;
  switch (node.type) {
    case Scalar.PLAIN:
      literal = to;
      break;
    case Scalar.QUOTE_DOUBLE:
      literal = JSON.stringify(to);
      break;
    case Scalar.QUOTE_SINGLE:
      literal = `'${to.replace(/'/g, "''")}'`;
      break;
    default:
      throw new Error(`"${key}" image is a block scalar — edit it with update_stack`);
  }

  // splice rather than doc.toString() so the rest of the stored file stays byte-identical
  const [start, end] = node.range;
  const patched = compose.slice(0, start) + literal + compose.slice(end);

  if (composeServices(patched)[key]?.image !== to) {
    throw new Error(`Patching "${key}" image did not round-trip — edit it with update_stack`);
  }
  return { compose: patched, key, from, to };
}

export function stackDrift(compose: string, stack: string, live: SwarmpitService[], target: string): string[] {
  const byName = new Map(live.map((s) => [s.serviceName, s]));
  const drift: string[] = [];

  for (const [key, spec] of Object.entries(composeServices(compose))) {
    const svc = byName.get(`${stack}_${key}`);
    if (!svc || !spec || typeof spec !== "object") continue;

    const image = spec.image;
    const liveImage = svc.repository?.image ?? (svc.repository?.name ? `${svc.repository.name}:${svc.repository.tag ?? ""}` : undefined);
    if (key !== target && typeof image === "string" && !image.includes("${") && liveImage) {
      if (normalizeImage(image) !== normalizeImage(liveImage)) {
        drift.push(`${key}: image file ${image}, live ${liveImage}`);
      }
    }

    const deploy = (spec.deploy ?? {}) as Record<string, unknown>;
    if (deploy.mode === "global" || svc.mode !== "replicated" || typeof svc.replicas !== "number") continue;
    const replicas = deploy.replicas ?? 1;
    if (typeof replicas === "number" && replicas !== svc.replicas) {
      drift.push(`${key}: replicas file ${replicas}, live ${svc.replicas}`);
    }
  }
  return drift;
}
