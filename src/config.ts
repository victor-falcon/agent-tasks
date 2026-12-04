import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "./errors.ts";
import { type Env, expandHome, resolvePath } from "./paths.ts";
import {
  type AgentSpec,
  CATCH_UP_VALUES,
  type CatchUp,
  Checker,
  checkAgent,
  checkChannelName,
  checkDuration,
  checkEnum,
  checkMachineName,
  checkNotify,
  checkString,
  checkTimezone,
  checkUnknownKeys,
  isObject,
  KEEP_OPEN_VALUES,
  type KeepOpen,
  type Task,
} from "./schema.ts";
import { notifierErrors } from "./notifiers/config.ts";
import { checkChannelRef, type TelegramConfig, telegramErrors } from "./telegram/config.ts";
import type { NotifierConfig, TaskNotifyEvent } from "./notifiers/types.ts";
import { defaultMaxDelay, formatDuration, parseDuration } from "./duration.ts";
import { systemTimezone } from "./time.ts";

// ---------------------------------------------------------------------------
// Types (see doc/roadmap/user-config.md)
// ---------------------------------------------------------------------------

/**
 * A launcher: a preset name, optionally with some of its commands overridden,
 * or every command written by hand. The commands themselves are validated by
 * the launcher module, not here.
 */
export interface LauncherConfig {
  preset?: string;
  [key: string]: unknown;
}

export interface Profile {
  match: string;
  agent?: AgentSpec | string;
  launcher?: LauncherConfig;
  skill?: string;
  env?: Record<string, string>;
  instructions?: string[];
  catch_up?: CatchUp;
  max_delay?: string;
  timeout?: string;
  keep_open?: KeepOpen;
  notify?: TaskNotifyEvent[];
  channel?: string;
}

/** How the hub reaches a machine: this machine itself, or an SSH host alias. Exactly one of the two. */
export interface MachineEntry {
  local?: true;
  ssh?: string;
}

export interface UserConfig {
  $schema?: string;
  data_dir?: string;
  /** This machine's name; `local` when unset. */
  machine?: string;
  /** The machines tasks can run on (on the hub). This machine's own name is implicitly local. */
  machines?: Record<string, MachineEntry>;
  /** Set only on clients: how to reach the hub, which holds the data and runs the runner. */
  hub?: { ssh: string };
  timezone?: string;
  runner?: { every?: string };
  launcher?: LauncherConfig;
  agent?: AgentSpec | string;
  skill?: string;
  profiles?: Profile[];
  instructions?: { subagent?: string[]; supervisor?: string[] };
  notifiers?: NotifierConfig[];
  /** The Telegram bot and its chats (channels); only on the hub. */
  telegram?: TelegramConfig;
  supervisor?: Record<string, unknown>;
  defaults?: { catch_up?: CatchUp; max_delay?: string; timeout?: string; keep_open?: KeepOpen; notify?: TaskNotifyEvent[]; channel?: string };
}

export interface LoadedConfig {
  /** Path of config.json, whether or not it exists. */
  file: string;
  /** Folder of config.json; relative paths in the config resolve against it. */
  dir: string;
  exists: boolean;
  config: UserConfig;
  env: Env;
}

/** The project's own defaults, used when neither the task nor the config sets a value. */
export const BUILTIN_DEFAULTS: Readonly<{
  agent: ResolvedAgent;
  launcher: LauncherConfig;
  skill: string;
  runner_every: string;
  catch_up: CatchUp;
  timeout: string;
  keep_open: KeepOpen;
  notify: TaskNotifyEvent[] | null;
  retries: number;
}> = {
  agent: { command: "claude", args: [], shell: false },
  launcher: { preset: "process" },
  skill: "run-agent-task",
  runner_every: "5m",
  catch_up: "latest",
  timeout: "45m",
  keep_open: "on_failure",
  notify: null,
  retries: 0,
};

// ---------------------------------------------------------------------------
// Loading and validation
// ---------------------------------------------------------------------------

const ROOT_FIELDS = [
  "$schema",
  "data_dir",
  "machine",
  "machines",
  "hub",
  "timezone",
  "runner",
  "launcher",
  "agent",
  "skill",
  "profiles",
  "instructions",
  "notifiers",
  "telegram",
  "supervisor",
  "defaults",
] as const;

const PROFILE_FIELDS = [
  "match",
  "agent",
  "launcher",
  "skill",
  "env",
  "instructions",
  "catch_up",
  "max_delay",
  "timeout",
  "keep_open",
  "notify",
  "channel",
] as const;

function checkStringArray(c: Checker, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.trim() !== "")) {
    c.fail("must be an array of non-empty strings");
  }
}

function checkLauncher(c: Checker, value: unknown): void {
  if (value === undefined) return;
  if (!isObject(value)) {
    c.fail('must be an object, e.g. { "preset": "process" }');
    return;
  }
  checkString(c.at("preset"), value.preset, { optional: true });
}

function checkProfile(c: Checker, value: unknown): void {
  if (!isObject(value)) {
    c.fail("must be an object with a `match` glob");
    return;
  }
  checkUnknownKeys(c, value, PROFILE_FIELDS);
  checkString(c.at("match"), value.match);
  checkAgent(c.at("agent"), value.agent);
  checkLauncher(c.at("launcher"), value.launcher);
  checkString(c.at("skill"), value.skill, { optional: true });
  if (value.env !== undefined) {
    if (!isObject(value.env) || !Object.values(value.env).every((v) => typeof v === "string")) {
      c.at("env").fail("must be an object of string values");
    }
  }
  checkStringArray(c.at("instructions"), value.instructions);
  checkEnum(c.at("catch_up"), value.catch_up, CATCH_UP_VALUES);
  checkDuration(c.at("max_delay"), value.max_delay);
  checkDuration(c.at("timeout"), value.timeout);
  checkEnum(c.at("keep_open"), value.keep_open, KEEP_OPEN_VALUES);
  checkNotify(c.at("notify"), value.notify);
  checkChannelName(c.at("channel"), value.channel);
}

function checkSection(c: Checker, value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (value === undefined) return false;
  if (!isObject(value)) {
    c.fail("must be an object");
    return false;
  }
  checkUnknownKeys(c, value, fields);
  return true;
}

function checkMachines(c: Checker, value: unknown, self: string): void {
  if (value === undefined) return;
  if (!isObject(value)) {
    c.fail('must be an object of machines, e.g. { "mac": { "ssh": "mac" } }');
    return;
  }
  for (const [name, entry] of Object.entries(value)) {
    const m = c.at(name);
    checkMachineName(m, name);
    if (!isObject(entry)) {
      m.fail('must be { "local": true } or { "ssh": "<host alias>" }');
      continue;
    }
    checkUnknownKeys(m, entry, ["local", "ssh"]);
    if (entry.local !== undefined && entry.local !== true) m.at("local").fail("must be true (leave it out otherwise)");
    checkString(m.at("ssh"), entry.ssh, { optional: true });
    const hasLocal = entry.local === true;
    const hasSsh = entry.ssh !== undefined;
    if (hasLocal === hasSsh) m.fail('needs exactly one of "local": true or "ssh": "<host alias>"');
    else if (hasLocal && name !== self) m.at("local").fail(`only this machine ("${self}", from \`machine\`) can be local`);
    else if (hasSsh && name === self) m.at("ssh").fail(`"${name}" is this machine (from \`machine\`); it is local, not reached over SSH`);
  }
}

/**
 * A profile's or the defaults' `channel` must be one of `telegram.channels`
 * (once that section is valid). Not on a client: it has no `telegram`, the
 * hub resolves channels.
 */
function checkChannelsExist(c: Checker, value: Record<string, unknown>, telegram: TelegramConfig | undefined): void {
  if (value.hub !== undefined) return;
  if (Array.isArray(value.profiles)) value.profiles.forEach((p, i) => isObject(p) && checkChannelRef(c.at(`profiles[${i}]`).at("channel"), telegram, p.channel));
  if (isObject(value.defaults)) checkChannelRef(c.at("defaults").at("channel"), telegram, value.defaults.channel);
}

/** Returns the list of problems with a config object; empty when valid. */
export function configErrors(value: unknown): string[] {
  const c = new Checker();
  if (!isObject(value)) {
    c.fail("the config must be a JSON object");
    return c.errors;
  }
  checkUnknownKeys(c, value, ROOT_FIELDS);
  checkString(c.at("data_dir"), value.data_dir, { optional: true });
  if (value.machine !== undefined) checkMachineName(c.at("machine"), value.machine);
  checkMachines(c.at("machines"), value.machines, typeof value.machine === "string" ? value.machine : DEFAULT_MACHINE);
  if (checkSection(c.at("hub"), value.hub, ["ssh"])) checkString(c.at("hub").at("ssh"), value.hub.ssh);
  if (value.hub !== undefined && value.machine === undefined) c.at("machine").fail('a client (with `hub`) must name itself, e.g. "machine": "mac", as the hub\'s `machines` knows it');
  if (value.hub !== undefined && value.machines !== undefined) c.at("machines").fail("only the hub keeps the machine registry; a client (with `hub`) must not set it");
  checkTimezone(c.at("timezone"), value.timezone);

  if (checkSection(c.at("runner"), value.runner, ["every"])) {
    checkDuration(c.at("runner").at("every"), value.runner.every);
  }
  checkLauncher(c.at("launcher"), value.launcher);
  checkAgent(c.at("agent"), value.agent);
  checkString(c.at("skill"), value.skill, { optional: true });

  if (value.profiles !== undefined) {
    if (!Array.isArray(value.profiles)) c.at("profiles").fail("must be an array");
    else value.profiles.forEach((p, i) => checkProfile(c.at(`profiles[${i}]`), p));
  }

  if (checkSection(c.at("instructions"), value.instructions, ["subagent", "supervisor"])) {
    checkStringArray(c.at("instructions").at("subagent"), value.instructions.subagent);
    checkStringArray(c.at("instructions").at("supervisor"), value.instructions.supervisor);
  }

  const telegramProblems = telegramErrors(value.telegram);
  c.errors.push(...telegramProblems);
  if (value.hub !== undefined && value.telegram !== undefined) c.at("telegram").fail("only the hub talks to Telegram (it holds the token); a client (with `hub`) must not set it");
  // Channel references are checked against a valid section only (otherwise its own errors say enough).
  const telegram = telegramProblems.length === 0 ? (value.telegram as TelegramConfig | undefined) : undefined;
  const telegramUsable = telegramProblems.length === 0;
  c.errors.push(...notifierErrors(value.notifiers, telegram, telegramUsable));
  if (value.supervisor !== undefined && !isObject(value.supervisor)) c.at("supervisor").fail("must be an object");

  if (checkSection(c.at("defaults"), value.defaults, ["catch_up", "max_delay", "timeout", "keep_open", "notify", "channel"])) {
    const d = c.at("defaults");
    checkEnum(d.at("catch_up"), value.defaults.catch_up, CATCH_UP_VALUES);
    checkDuration(d.at("max_delay"), value.defaults.max_delay);
    checkDuration(d.at("timeout"), value.defaults.timeout);
    checkEnum(d.at("keep_open"), value.defaults.keep_open, KEEP_OPEN_VALUES);
    checkNotify(d.at("notify"), value.defaults.notify);
    checkChannelName(d.at("channel"), value.defaults.channel);
  }
  if (telegramUsable) checkChannelsExist(c, value, telegram);
  return c.errors;
}

/** Loads config.json. A missing file means "all defaults"; an invalid one is an error. */
export function loadConfig(file: string, dir: string, env: Env): LoadedConfig {
  if (!existsSync(file)) return { file, dir, exists: false, config: {}, env };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(file, [`not valid JSON: ${(err as Error).message}`]);
  }
  const errors = configErrors(parsed);
  if (errors.length > 0) throw new ConfigError(file, errors);
  return { file, dir, exists: true, config: parsed as UserConfig, env };
}

// ---------------------------------------------------------------------------
// Machines: one hub holds the data and runs the runner; clients reach it over SSH
// ---------------------------------------------------------------------------

/** This machine's name when the config does not set `machine`. */
export const DEFAULT_MACHINE = "local";

/** This machine's name (`machine` in the config, or `local`). */
export function localMachine(config: UserConfig): string {
  return config.machine ?? DEFAULT_MACHINE;
}

/** Whether this machine is the hub: any machine without a `hub` entry is one. */
export function isHub(config: UserConfig): boolean {
  return config.hub === undefined;
}

/** How to reach each machine tasks can run on, by name: this machine (always local) plus the registry. */
export function knownMachines(config: UserConfig): Record<string, MachineEntry> {
  return { ...config.machines, [localMachine(config)]: { local: true } };
}

/** Whether tasks can be given this machine: this machine or one in the registry. */
export function isKnownMachine(config: UserConfig, name: string): boolean {
  return Object.hasOwn(knownMachines(config), name);
}

// ---------------------------------------------------------------------------
// Resolution: task > first matching profile > config root > built-in defaults
// ---------------------------------------------------------------------------

export interface ResolvedAgent {
  command: string;
  args: string[];
  shell: boolean;
}

export interface Resolved {
  agent: ResolvedAgent;
  launcher: LauncherConfig;
  skill: string;
  env: Record<string, string>;
  /** Absolute paths of the personal instruction files, in reading order. */
  instructions: string[];
  catch_up: CatchUp;
  max_delay: string;
  timeout: string;
  keep_open: KeepOpen;
  /** Null: each notifier's own `events` decide. */
  notify: TaskNotifyEvent[] | null;
  /** The Telegram channel `agent-tasks send` writes to from this task's runs; null without a `telegram` section. */
  channel: string | null;
  retries: number;
  timezone: string;
  runner_every: string;
  /** The `match` of the profile that applied, or null. */
  profile: string | null;
}

export type ResolvedKey = Exclude<keyof Resolved, "profile">;

export type SourceLayer = "task" | "profile" | "config" | "default";

/** Where a value came from: the layer, plus a detail such as the profile's `match`. */
export interface Source {
  layer: SourceLayer;
  detail?: string;
}

export type Sources = Record<ResolvedKey, Source>;

/** `task`, `profile ~/Projects/**`, `config defaults`, `default (…)`. */
export function formatSource(source: Source): string {
  if (!source.detail) return source.layer;
  return source.layer === "default" ? `default (${source.detail})` : `${source.layer} ${source.detail}`;
}

export interface Resolution extends Resolved {
  sources: Sources;
}

function normalizeAgent(agent: AgentSpec | string): ResolvedAgent {
  if (typeof agent === "string") return { command: agent, args: [], shell: false };
  return { command: agent.command, args: [...(agent.args ?? [])], shell: agent.shell ?? false };
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Whether a profile `match` glob fits a task folder. `dir/**` also matches `dir` itself. */
export function profileMatches(pattern: string, cwd: string, env: Env): boolean {
  const glob = stripTrailingSlash(expandHome(pattern, env));
  const path = stripTrailingSlash(resolvePath(cwd, env));
  if (new Bun.Glob(glob).match(path)) return true;
  return glob.endsWith("/**") && glob.slice(0, -3) === path;
}

export function findProfile(config: UserConfig, cwd: string, env: Env): Profile | null {
  return config.profiles?.find((p) => profileMatches(p.match, cwd, env)) ?? null;
}

/** The candidate values of one setting, strongest first. Missing layers are skipped. */
interface Layers<T> {
  task?: T | null;
  profile?: T | null;
  config?: T | null;
  /** Detail for the config layer, e.g. `defaults` for `config.defaults.*`. */
  configDetail?: string;
  builtin: T;
  builtinDetail?: string;
}

/** The fields `resolveFor` needs; a full Task works, and so does a partial one. */
export type ResolvableTask = Pick<Task, "cwd"> & Partial<Pick<Task, "agent" | "catch_up" | "max_delay" | "timeout" | "retries" | "keep_open" | "notify" | "channel" | "schedule">>;

/** Resolves every per-task setting and records where each one came from. */
export function resolveFor(task: ResolvableTask, loaded: LoadedConfig): Resolution {
  const { config, env } = loaded;
  const profile = findProfile(config, task.cwd, env);
  const profileSource: Source = profile ? { layer: "profile", detail: profile.match } : { layer: "profile" };
  const sources = {} as Sources;
  const take = <T>(key: ResolvedKey, l: Layers<T>): T => {
    const candidates: [T | null | undefined, Source][] = [
      [l.task, { layer: "task" }],
      [l.profile, profileSource],
      [l.config, l.configDetail ? { layer: "config", detail: l.configDetail } : { layer: "config" }],
    ];
    for (const [value, source] of candidates) {
      if (value !== undefined && value !== null) {
        sources[key] = source;
        return value;
      }
    }
    sources[key] = l.builtinDetail ? { layer: "default", detail: l.builtinDetail } : { layer: "default" };
    return l.builtin;
  };
  const builtin = structuredClone(BUILTIN_DEFAULTS);
  const defaults = config.defaults;

  const agent = normalizeAgent(take<AgentSpec | string>("agent", { task: task.agent, profile: profile?.agent, config: config.agent, builtin: builtin.agent }));
  const launcher = structuredClone(take("launcher", { profile: profile?.launcher, config: config.launcher, builtin: builtin.launcher }));
  const skill = take("skill", { profile: profile?.skill, config: config.skill, builtin: builtin.skill });
  const catch_up = take("catch_up", { task: task.catch_up, profile: profile?.catch_up, config: defaults?.catch_up, configDetail: "defaults", builtin: builtin.catch_up });
  const timeout = take("timeout", { task: task.timeout, profile: profile?.timeout, config: defaults?.timeout, configDetail: "defaults", builtin: builtin.timeout });
  const keep_open = take("keep_open", { task: task.keep_open, profile: profile?.keep_open, config: defaults?.keep_open, configDetail: "defaults", builtin: builtin.keep_open });
  const notify = take<TaskNotifyEvent[] | null>("notify", {
    task: task.notify,
    profile: profile?.notify,
    config: defaults?.notify,
    configDetail: "defaults",
    builtin: builtin.notify,
  });
  const channel = take<string | null>("channel", {
    task: task.channel,
    profile: profile?.channel,
    config: defaults?.channel ?? config.telegram?.default_channel,
    configDetail: defaults?.channel ? "defaults" : "telegram.default_channel",
    builtin: null,
  });
  const retries = take("retries", { task: task.retries, builtin: builtin.retries });
  const runner_every = take("runner_every", { config: config.runner?.every, builtin: builtin.runner_every });
  const timezone = take("timezone", {
    task: task.schedule?.type === "cron" ? task.schedule.timezone : undefined,
    config: config.timezone,
    builtin: systemTimezone(),
    builtinDetail: "system",
  });
  const max_delay = take("max_delay", {
    task: task.max_delay,
    profile: profile?.max_delay,
    config: defaults?.max_delay,
    configDetail: "defaults",
    builtin: formatDuration(defaultMaxDelay(parseDuration(runner_every))),
    builtinDetail: "3 × runner.every, at least 15m",
  });

  // Environment and instructions add up instead of replacing each other.
  const envVars = { ...(profile?.env ?? {}) };
  sources.env = profile?.env ? profileSource : { layer: "default" };

  const instructionsDir = join(loaded.dir, "instructions");
  const rootInstructions = config.instructions?.subagent ?? [];
  const profileInstructions = profile?.instructions ?? [];
  const instructions = [...rootInstructions, ...profileInstructions].map((f) => resolvePath(f, env, instructionsDir));
  if (profileInstructions.length > 0) {
    sources.instructions = rootInstructions.length > 0 ? { ...profileSource, detail: `${profileSource.detail} (after config)` } : profileSource;
  } else {
    sources.instructions = rootInstructions.length > 0 ? { layer: "config" } : { layer: "default" };
  }

  return {
    agent,
    launcher,
    skill,
    env: envVars,
    instructions,
    catch_up,
    max_delay,
    timeout,
    keep_open,
    notify,
    channel,
    retries,
    timezone,
    runner_every,
    profile: profile?.match ?? null,
    sources,
  };
}
