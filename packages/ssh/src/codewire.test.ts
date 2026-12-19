import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverCodewireSshHosts, parseCodewireEnvironments } from "./codewire.ts";

describe("codewire ssh discovery", () => {
  it("parses running local and cloud sandboxes and skips stopped or non-sandbox entries", () => {
    const raw = JSON.stringify([
      {
        type: "sandbox",
        name: "api-dev",
        placement: "platform",
        state: "running",
        running: true,
      },
      {
        type: "sandbox",
        name: "local-box",
        placement: "local",
        state: "running",
        running: true,
      },
      {
        type: "sandbox",
        name: "stopped-box",
        placement: "local",
        state: "stopped",
        running: false,
      },
      {
        type: "host",
        name: "my-linux-host",
        placement: "platform",
        state: "running",
        running: true,
      },
      {
        type: "sandbox",
        name: "bad name with spaces",
        placement: "platform",
        state: "running",
        running: true,
      },
    ]);

    assert.deepEqual(parseCodewireEnvironments(raw), [
      {
        alias: "cw-cloud-api-dev",
        hostname: "api-dev",
        username: null,
        port: null,
        source: "codewire",
      },
      {
        alias: "cw-local-local-box",
        hostname: "local-box",
        username: null,
        port: null,
        source: "codewire",
      },
    ]);
  });

  it("returns an empty list on invalid JSON", () => {
    assert.deepEqual(parseCodewireEnvironments("not json"), []);
    assert.deepEqual(parseCodewireEnvironments("{}"), []);
  });

  it.effect("returns empty when ~/.ssh/config has no Codewire block", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cw-test-" });
      const hosts = yield* discoverCodewireSshHosts({ homeDir });
      assert.deepEqual(hosts, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("degrades cleanly to empty when cw is not installed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cw-test-" });
      yield* fs.makeDirectory(path.join(homeDir, ".ssh"), { recursive: true });
      yield* fs.writeFileString(
        path.join(homeDir, ".ssh", "config"),
        "Host cw-cloud-*\n  ProxyCommand cw --cloud shell --stdio %n\n",
      );
      const hosts = yield* discoverCodewireSshHosts({
        homeDir,
        command: "definitely-not-a-real-cw-binary-t3code-test",
      });
      assert.deepEqual(hosts, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
