import type { DesktopDiscoveredSshHost } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const DEFAULT_CODEWIRE_DISCOVERY_TIMEOUT_MS = 10_000;

const CodewireInventoryItemSchema = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  placement: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  running: Schema.optionalKey(Schema.Boolean),
});

const CodewireInventorySchema = Schema.Array(CodewireInventoryItemSchema);

const decodeCodewireInventory = Schema.decodeUnknownSync(
  Schema.fromJsonString(CodewireInventorySchema),
);

function codewireAliasPrefix(placement: string | undefined): "cw-local-" | "cw-cloud-" | null {
  if (placement === "local") return "cw-local-";
  if (placement === "platform" || placement === "cloud") return "cw-cloud-";
  return null;
}

/**
 * Parses `cw ls --output json` into discoverable SSH host suggestions.
 *
 * Only running sandboxes are surfaced: trusted hosts are reached with
 * `cw shell`, and stopped environments cannot accept SSH connections until
 * started.
 */
export function parseCodewireEnvironments(raw: string): ReadonlyArray<DesktopDiscoveredSshHost> {
  let items: ReadonlyArray<typeof CodewireInventoryItemSchema.Type>;
  try {
    items = decodeCodewireInventory(raw);
  } catch {
    return [];
  }

  const hosts = new Map<string, DesktopDiscoveredSshHost>();
  for (const item of items) {
    if (item.type !== "sandbox") continue;
    const isRunning = item.running === true || item.state === "running";
    if (!isRunning) continue;

    const name = item.name?.trim() ?? "";
    if (name.length === 0 || /\s/u.test(name)) continue;

    const prefix = codewireAliasPrefix(item.placement);
    if (prefix === null) continue;

    const alias = `${prefix}${name}`;
    hosts.set(alias, {
      alias,
      hostname: name,
      username: null,
      port: null,
      source: "codewire",
    });
  }

  return [...hosts.values()].toSorted((left, right) => left.alias.localeCompare(right.alias));
}

const hasCodewireSshConfig = Effect.fnUntraced(function* (homeDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(homeDir, ".ssh", "config");
  if (!(yield* fs.exists(configPath))) {
    return false;
  }
  const contents = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => ""));
  return /\bcw-(?:cloud|local)-\*/u.test(contents);
});

const runCodewireList = Effect.fn("ssh/codewire.runCodewireList")(function* (
  command: string,
  placementFlag: "--local" | "--cloud",
  timeoutMs: number,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, ["ls", placementFlag, "--output", "json"], {
          stdout: "pipe",
          stderr: "ignore",
          stdin: "ignore",
        }),
      );
      const chunks = yield* Stream.runCollect(Stream.decodeText(child.stdout));
      const exitCode = yield* child.exitCode;
      if (exitCode !== 0) {
        return "";
      }
      return Array.from(chunks).join("");
    }),
  ).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.map(Option.getOrElse(() => "")),
    Effect.orElseSucceed(() => ""),
  );
  return output;
});

/**
 * Discovers running Codewire local VMs and cloud sandboxes when the user has
 * configured Codewire's managed SSH block (`cw setup ssh`) and `cw` is
 * available on PATH. Always degrades cleanly to `[]` when Codewire is not
 * installed or unreachable.
 */
export const discoverCodewireSshHosts = Effect.fn("ssh/codewire.discoverCodewireSshHosts")(
  function* (input?: {
    readonly homeDir?: string;
    readonly command?: string;
    readonly timeoutMs?: number;
    readonly skipConfigCheck?: boolean;
  }) {
    if (input?.skipConfigCheck !== true) {
      const env = yield* Config.all({
        home: Config.String("HOME").pipe(Config.option),
        userProfile: Config.String("USERPROFILE").pipe(Config.option),
      });
      const homeDir =
        input?.homeDir ??
        Option.getOrUndefined(env.home) ??
        Option.getOrUndefined(env.userProfile) ??
        "";
      if (homeDir.trim().length === 0) {
        return [];
      }
      const configured = yield* hasCodewireSshConfig(homeDir);
      if (!configured) {
        return [];
      }
    }

    const command = input?.command ?? "cw";
    const timeoutMs = input?.timeoutMs ?? DEFAULT_CODEWIRE_DISCOVERY_TIMEOUT_MS;
    const [localStdout, cloudStdout] = yield* Effect.all(
      [
        runCodewireList(command, "--local", timeoutMs),
        runCodewireList(command, "--cloud", timeoutMs),
      ],
      { concurrency: "unbounded" },
    );

    const merged = new Map<string, DesktopDiscoveredSshHost>();
    for (const host of [
      ...parseCodewireEnvironments(localStdout),
      ...parseCodewireEnvironments(cloudStdout),
    ]) {
      merged.set(host.alias, host);
    }
    return [...merged.values()].toSorted((left, right) => left.alias.localeCompare(right.alias));
  },
);
