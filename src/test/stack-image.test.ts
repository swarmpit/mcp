import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { registerServiceTools } from "../tools/services.js";
import { registerStackTools } from "../tools/stacks.js";
import { normalizeImage, patchServiceImage, splitImage } from "../stack-image.js";
import { SwarmpitApiError } from "../client.js";

function mockServer() {
  const handlers: Record<string, Function> = {};
  return {
    handlers,
    tool(name: string, _desc: string, _schema: unknown, handler: Function) {
      handlers[name] = handler;
    },
  };
}

const text = (result: any) => result.content?.[0]?.text as string;
const json = (result: any) => JSON.parse(text(result));

function svc(overrides: Record<string, unknown>) {
  return {
    id: "id",
    serviceName: "app_api",
    stack: "app",
    mode: "replicated",
    replicas: 1,
    state: "running",
    status: { tasks: { running: 1, total: 1 }, update: "", message: "" },
    repository: { name: "ghcr.io/acme/api", tag: "1.0", image: "ghcr.io/acme/api:1.0", imageDigest: "sha256:aaa" },
    variables: [{ name: "DB_PASSWORD", value: "hunter2" }],
    networks: [{ networkName: "app_default" }],
    mounts: [],
    labels: [],
    ...overrides,
  };
}

const notFound = () => Promise.reject(new SwarmpitApiError(400, "Bad Request", '{"error":"Stackfile not found"}'));

describe("list_services", () => {
  const services = [
    svc({ id: "1", serviceName: "app_api" }),
    svc({
      id: "2",
      serviceName: "app_worker",
      repository: { name: "ghcr.io/acme/worker", tag: "2.0", image: "ghcr.io/acme/worker:2.0", imageDigest: "sha256:bbb" },
    }),
    svc({
      id: "3",
      serviceName: "swarmpit_agent",
      stack: "swarmpit",
      mode: "global",
      replicas: null,
      repository: { name: "swarmpit/agent", tag: "latest", image: "swarmpit/agent:latest", imageDigest: "sha256:ccc" },
    }),
  ];
  function run(args: Record<string, unknown>, redact: "all" | "none" = "all") {
    const server = mockServer();
    registerServiceTools(server as never, { listServices: () => Promise.resolve(services) } as never, redact);
    return server.handlers.list_services(args).then(json);
  }

  it("returns a summary by default", async () => {
    const out = await run({});
    assert.equal(out.length, 3);
    assert.deepEqual(out[0], {
      id: "1",
      serviceName: "app_api",
      stack: "app",
      image: "ghcr.io/acme/api:1.0",
      imageDigest: "sha256:aaa",
      mode: "replicated",
      replicas: 1,
      state: "running",
      tasks: { running: 1, total: 1 },
    });
    assert.equal(out[2].replicas, undefined);
    assert.ok(!JSON.stringify(out).includes("hunter2"));
  });

  it("filters by stack, name and image", async () => {
    assert.deepEqual((await run({ stack: "app" })).map((s: any) => s.id), ["1", "2"]);
    assert.deepEqual((await run({ name: "WORK" })).map((s: any) => s.id), ["2"]);
    assert.deepEqual((await run({ image: "swarmpit/" })).map((s: any) => s.id), ["3"]);
    assert.deepEqual((await run({ stack: "app", image: "worker" })).map((s: any) => s.id), ["2"]);
    assert.deepEqual(await run({ stack: "nope" }), []);
  });

  it("full returns sanitized specs, filtered", async () => {
    const out = await run({ full: true, name: "api" });
    assert.equal(out.length, 1);
    assert.equal(out[0].variables[0].value, "[REDACTED]");
    assert.ok(out[0].networks);
  });

  it("full respects redact none", async () => {
    const out = await run({ full: true, name: "api" }, "none");
    assert.equal(out[0].variables[0].value, "hunter2");
  });
});

describe("redeploy_service stack file warning", () => {
  function harness(getStackFile: () => Promise<{ compose: string }>, service = svc({})) {
    const redeploys: [string, string | undefined][] = [];
    const client = {
      getService: () => Promise.resolve(service),
      redeployService: (id: string, tag?: string) => {
        redeploys.push([id, tag]);
        return Promise.resolve();
      },
      getStackFile,
    };
    const server = mockServer();
    registerServiceTools(server as never, client as never, "all");
    return { redeploys, run: (args: Record<string, unknown>) => server.handlers.redeploy_service(args) };
  }
  const FILE = "services:\n  api:\n    image: ghcr.io/acme/api:1.0\n";

  it("warns when the stack file still pins the old tag", async () => {
    const { redeploys, run } = harness(() => Promise.resolve({ compose: FILE }));
    const out = json(await run({ id: "app_api", tag: "1.1" }));
    assert.deepEqual(redeploys, [["app_api", "1.1"]]);
    assert.equal(out.redeployed, true);
    assert.match(out.warning, /still pins api to ghcr\.io\/acme\/api:1\.0/);
    assert.match(out.warning, /set_stack_image/);
  });

  it("stays quiet when the file already has the tag", async () => {
    const { run } = harness(() => Promise.resolve({ compose: FILE }));
    assert.equal(json(await run({ id: "app_api", tag: "1.0" })).warning, undefined);
  });

  it("treats an untagged image as latest", async () => {
    const { run } = harness(() => Promise.resolve({ compose: "services:\n  api:\n    image: acme/api\n" }));
    assert.equal(json(await run({ id: "app_api", tag: "latest" })).warning, undefined);
  });

  it("stays quiet when the stack has no stored file", async () => {
    const { run } = harness(notFound);
    const out = json(await run({ id: "app_api", tag: "1.1" }));
    assert.equal(out.redeployed, true);
    assert.equal(out.warning, undefined);
  });

  it("stays quiet for services outside a stack and without a tag", async () => {
    let fileReads = 0;
    const read = () => {
      fileReads++;
      return Promise.resolve({ compose: FILE });
    };
    await harness(read, svc({ stack: undefined, serviceName: "lonely" })).run({ id: "lonely", tag: "1.1" });
    await harness(read).run({ id: "app_api" });
    assert.equal(fileReads, 0);
  });

  it("a failing check does not fail the redeploy", async () => {
    const { redeploys, run } = harness(() => Promise.reject(new Error("couch down")));
    const result = await run({ id: "app_api", tag: "1.1" });
    assert.equal(result.isError, undefined);
    assert.equal(redeploys.length, 1);
    assert.match(json(result).warning, /could not check.*couch down/);
  });
});

describe("patchServiceImage", () => {
  it("changes only the image bytes, unquoted", () => {
    const file = "# prod\nservices:\n  api:\n    image: ghcr.io/acme/api:1.0   # pinned\n    environment:\n      - TOKEN=abc\n  web:\n    image: nginx:1.25\n";
    const patch = patchServiceImage(file, "app", "api", "1.1");
    assert.equal(patch.compose, file.replace("ghcr.io/acme/api:1.0", "ghcr.io/acme/api:1.1"));
    assert.equal(patch.from, "ghcr.io/acme/api:1.0");
    assert.equal(patch.to, "ghcr.io/acme/api:1.1");
  });

  it("keeps double and single quotes", () => {
    const dq = 'services:\n  api:\n    image: "acme/api:1.0"\n';
    assert.equal(patchServiceImage(dq, "app", "api", "2").compose, 'services:\n  api:\n    image: "acme/api:2"\n');
    const sq = "services:\n  api:\n    image: 'acme/api:1.0'\n";
    assert.equal(patchServiceImage(sq, "app", "api", "2").compose, "services:\n  api:\n    image: 'acme/api:2'\n");
  });

  it("handles a registry port and drops a digest pin", () => {
    const file = "services:\n  api:\n    image: reg.local:5000/team/api:1.0@sha256:deadbeef\n";
    assert.equal(patchServiceImage(file, "app", "api", "1.1").compose, "services:\n  api:\n    image: reg.local:5000/team/api:1.1\n");
    const untagged = "services:\n  api:\n    image: reg.local:5000/team/api\n";
    assert.equal(patchServiceImage(untagged, "app", "api", "3").compose, "services:\n  api:\n    image: reg.local:5000/team/api:3\n");
  });

  it("accepts the full swarm service name", () => {
    const file = "services:\n  api:\n    image: acme/api:1\n";
    assert.equal(patchServiceImage(file, "app", "app_api", "2").key, "api");
  });

  it("refuses what it cannot patch safely", () => {
    assert.throws(() => patchServiceImage("services:\n  api:\n    image: acme/api:1\n", "app", "web", "2"), /not in the stack file.*Services: api/);
    assert.throws(() => patchServiceImage("services:\n  api:\n    image: acme/api:${TAG}\n", "app", "api", "2"), /interpolation/);
    assert.throws(
      () => patchServiceImage("x-img: &img acme/api:1\nservices:\n  api:\n    image: *img\n", "app", "api", "2"),
      /alias/
    );
    assert.throws(() => patchServiceImage("services:\n  api:\n    build: .\n", "app", "api", "2"), /no image/);
    assert.throws(() => patchServiceImage("services:\n  api:\n    image: acme/api:1\n", "app", "api", "2\n    privileged: true"), /Invalid image tag/);
  });
});

describe("image refs", () => {
  it("splits and normalises", () => {
    assert.deepEqual(splitImage("reg:5000/a/b:1@sha256:x"), { repo: "reg:5000/a/b", tag: "1", digest: "sha256:x" });
    assert.deepEqual(splitImage("reg:5000/a/b"), { repo: "reg:5000/a/b" });
    assert.equal(normalizeImage("docker.io/library/nginx"), "nginx:latest");
    assert.equal(normalizeImage("nginx:1.25@sha256:abc"), "nginx:1.25");
  });
});

describe("set_stack_image", () => {
  const FILE = `services:
  api:
    image: ghcr.io/acme/api:1.0 # keep me
    environment:
      DB_PASSWORD: hunter2
    deploy:
      replicas: 2
  web:
    image: nginx:1.25
`;
  const LIVE_COMPOSE = FILE.replace("hunter2", "hunter3");

  function harness(live: any[], file: () => Promise<{ compose: string }> = () => Promise.resolve({ compose: FILE })) {
    const updates: [string, string, string | undefined][] = [];
    const client = {
      getStackFile: file,
      getStackServices: () => Promise.resolve(live),
      getStackCompose: () => Promise.resolve({ compose: LIVE_COMPOSE }),
      updateStack: (name: string, compose: string, comment?: string) => {
        updates.push([name, compose, comment]);
        return Promise.resolve();
      },
    };
    const server = mockServer();
    registerStackTools(server as never, client as never, "all");
    return { updates, run: (args: Record<string, unknown>) => server.handlers.set_stack_image(args) };
  }
  const inSync = () => [
    svc({ serviceName: "app_api", replicas: 2 }),
    svc({
      serviceName: "app_web",
      repository: { name: "nginx", tag: "1.25", image: "nginx:1.25", imageDigest: "sha256:ddd" },
    }),
  ];

  it("patches the file and deploys it with a default comment", async () => {
    const { updates, run } = harness(inSync());
    const out = json(await run({ stack: "app", service: "api", tag: "1.1" }));
    assert.deepEqual(out, { updated: true, stack: "app", service: "api", from: "ghcr.io/acme/api:1.0", to: "ghcr.io/acme/api:1.1" });
    assert.equal(updates.length, 1);
    assert.equal(updates[0][0], "app");
    assert.equal(updates[0][1], FILE.replace("api:1.0", "api:1.1"));
    assert.equal(updates[0][2], "set api image to 1.1");
  });

  it("never echoes the stack file", async () => {
    const { run } = harness(inSync());
    for (const args of [{}, { dry_run: true }]) {
      const out = text(await run({ stack: "app", service: "api", tag: "1.1", ...args }));
      assert.ok(!out.includes("hunter"), out);
    }
  });

  it("refuses when other services drifted, and says what would roll back", async () => {
    const live = inSync();
    live[0].replicas = 5;
    live[1].repository = { name: "nginx", tag: "1.27", image: "nginx:1.27", imageDigest: "sha256:eee" };
    const { updates, run } = harness(live);
    const result = await run({ stack: "app", service: "api", tag: "1.1" });
    assert.equal(result.isError, true);
    assert.match(text(result), /api: replicas file 2, live 5/);
    assert.match(text(result), /web: image file nginx:1\.25, live nginx:1\.27/);
    assert.equal(updates.length, 0);
  });

  it("does not count the target's own image as drift", async () => {
    const live = inSync();
    live[0].repository = { name: "ghcr.io/acme/api", tag: "1.1", image: "ghcr.io/acme/api:1.1", imageDigest: "sha256:fff" };
    const { updates, run } = harness(live);
    assert.equal(json(await run({ stack: "app", service: "api", tag: "1.1" })).updated, true);
    assert.equal(updates.length, 1);
  });

  it("deploys over drift with force and reports what it rolled back", async () => {
    const live = inSync();
    live[0].replicas = 5;
    const { updates, run } = harness(live);
    const out = json(await run({ stack: "app", service: "app_api", tag: "1.1", force: true, comment: "bump api" }));
    assert.equal(out.updated, true);
    assert.deepEqual(out.rolledBack, ["api: replicas file 2, live 5"]);
    assert.equal(updates[0][2], "bump api");
  });

  it("dry_run reports drift and changes without writing", async () => {
    const live = inSync();
    live[0].replicas = 5;
    const { updates, run } = harness(live);
    const out = json(await run({ stack: "app", service: "api", tag: "1.1", dry_run: true }));
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.drift, ["api: replicas file 2, live 5"]);
    assert.deepEqual(out.changes.services.changed.api.image, { from: "ghcr.io/acme/api:1.0", to: "ghcr.io/acme/api:1.1" });
    assert.equal(updates.length, 0);
  });

  it("is a no-op when the file already pins the tag", async () => {
    const { updates, run } = harness(inSync());
    const out = json(await run({ stack: "app", service: "api", tag: "1.0" }));
    assert.equal(out.updated, false);
    assert.equal(updates.length, 0);
  });

  it("errors on an unknown service or a stack without a file", async () => {
    const unknown = await harness(inSync()).run({ stack: "app", service: "db", tag: "1" });
    assert.equal(unknown.isError, true);
    assert.match(text(unknown), /"db" is not in the stack file/);

    const missing = await harness(inSync(), notFound).run({ stack: "app", service: "api", tag: "1" });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /no stored stack file/);
  });

  it("ignores global services and services the file does not know", async () => {
    const file = "services:\n  api:\n    image: acme/api:1\n  agent:\n    image: swarmpit/agent\n    deploy:\n      mode: global\n";
    const live = [
      svc({ serviceName: "app_api", replicas: 1, repository: { name: "acme/api", tag: "1", image: "acme/api:1" } }),
      svc({ serviceName: "app_agent", mode: "global", replicas: null, repository: { name: "swarmpit/agent", tag: "latest", image: "swarmpit/agent:latest" } }),
      svc({ serviceName: "app_orphan", replicas: 9 }),
    ];
    const { updates, run } = harness(live, () => Promise.resolve({ compose: file }));
    assert.equal(json(await run({ stack: "app", service: "api", tag: "2" })).updated, true);
    assert.equal(parse(updates[0][1]).services.api.image, "acme/api:2");
  });
});
