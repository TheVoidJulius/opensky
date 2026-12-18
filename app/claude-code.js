// Claude Code connection. Opensky runs the user's own, unmodified `claude`
// CLI, which they installed and signed in to themselves. Opensky never reads
// Claude credentials, never stores tokens and never offers its own sign-in.
const { spawn: spawnProcess } = require("node:child_process");
const { createInterface } = require("node:readline");
const { homedir, tmpdir } = require("node:os");
const { join, dirname, delimiter } = require("node:path");
const {
  existsSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const LocalVision = require("./local-vision");
const { format } = require("./local-vision");

const models = ["sonnet", "opus", "haiku"];
const stepTimeout = 120000;
const statusTimeout = 20000;
// The only tool Claude Code adds by itself in print mode with --json-schema.
// It returns the structured reply and cannot touch the computer.
const allowedTools = new Set(["StructuredOutput"]);
const exitTimeout = 10000;
// Claude Code plans that bill to a Claude subscription, as `claude auth status`
// reports them. Anything else is refused before a screenshot is taken.
const plans = new Set(["pro", "max", "team", "enterprise"]);
// The bar only ever shows one of these. CLI output can hold private paths or
// account details, so it is never forwarded.
const messages = {
  install:
    "Install Claude Code, sign in with your Claude account, then reopen Settings.",
  signIn:
    "Run claude in a terminal and sign in with your Claude account, then click Refresh.",
  billing:
    "Claude Code isn’t using a Claude subscription. Run claude, sign in with your Claude Pro or Max account, then click Refresh.",
  plan: "Opensky couldn’t confirm your Claude plan. Update Claude Code, then click Refresh.",
  tools:
    "Claude Code started with tools Opensky can’t allow. Update Claude Code and try again.",
  limit: "You’ve reached your Claude plan’s usage limit. Try again later.",
  timeout: "Claude Code took too long to reply. Try a shorter request.",
  failed:
    "Claude Code couldn’t finish this request. Check that claude works in a terminal, then try again.",
};
// Only failures with one of the messages above reach the bar.
class Failure extends Error {}
const fail = (name) => new Failure(messages[name]);

function command(env = process.env) {
  const win = process.platform === "win32";
  const home = homedir();
  const folders = [
    join(home, ".local", "bin"),
    join(home, ".claude", "local"),
    ...(win
      ? [join(env.APPDATA || home, "npm")]
      : ["/opt/homebrew/bin", "/usr/local/bin"]),
    ...(env.PATH || env.Path || "").split(delimiter),
  ];
  for (const dir of folders.filter(Boolean)) {
    const file = join(dir, win ? "claude.exe" : "claude");
    if (existsSync(file)) {
      const real = realpathSync(file);
      if (!real.endsWith(".js")) return [file, []];
      const node = join(dirname(file), "node");
      return [existsSync(node) ? node : "node", [real]];
    }
    // npm installs a .cmd shim on Windows. Run its script with node instead,
    // so arguments are never parsed by cmd.exe.
    const js = join(
      dir,
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "cli.js",
    );
    if (win && existsSync(js)) return ["node.exe", [js]];
  }
  throw fail("install");
}

// Pass only what the CLI needs to find its own sign-in, temp space and proxy.
// API keys stay out, so requests use the subscription and Opensky's other
// keys never reach the child.
const keep = new Set(
  [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "CLAUDE_CONFIG_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
  ].map((name) => name.toUpperCase()),
);
function environment(env = process.env) {
  const result = {};
  // Windows names are case-insensitive. Keep the original spelling.
  for (const [name, value] of Object.entries(env))
    if (keep.has(name.toUpperCase()) && typeof value === "string")
      result[name] = value;
  return result;
}

// Everything Opensky can verify before it uses a reply. Anything unexpected
// stops the run: no built-in tools, no MCP servers, no user plugins.
function checkInit(message) {
  const { tools, mcp_servers: servers, plugins = [] } = message;
  if (
    !Array.isArray(tools) ||
    !Array.isArray(servers) ||
    !Array.isArray(plugins) ||
    tools.some((name) => !allowedTools.has(name)) ||
    servers.length ||
    plugins.some((plugin) => plugin?.path !== "builtin")
  )
    throw fail("tools");
  // "none" means the run signs in with the Claude account, not an API key.
  if (message.apiKeySource !== "none") throw fail("billing");
}

function arguments_(model, system, schema) {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--safe-mode",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--effort",
    "low",
    "--system-prompt-file",
    system,
    ...(schema ? ["--json-schema", JSON.stringify(schema)] : []),
  ];
}

// The reply only counts once the CLI exits cleanly with exactly one result.
// Cancellation and the deadline stay active until then.
function collect(child, signal, { timeout, exit }, onEvent) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let result;
    let exitTimer;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      signal?.removeEventListener("abort", abort);
      if (error) {
        if (child.exitCode === null && !child.killed) child.kill();
        reject(error);
      } else resolve(result);
    };
    const abort = () => finish(signal.reason ?? Error("Cancelled."));
    const timer = setTimeout(() => finish(fail("timeout")), timeout);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (e) =>
      finish(fail(e.code === "ENOENT" ? "install" : "failed")),
    );
    // Drained but never shown. It can hold paths and account details.
    child.stderr?.resume();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (settled || !line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      try {
        if (!onEvent(event)) return;
        // A second terminal record contradicts the first.
        if (result) throw fail("failed");
        result = event;
        exitTimer = setTimeout(() => finish(fail("failed")), exit);
      } catch (e) {
        finish(e);
      }
    });
    child.on("close", (code) =>
      finish(code === 0 && result ? null : fail("failed")),
    );
  });
}

function account(data) {
  if (data?.loggedIn !== true) throw fail("signIn");
  if (data.authMethod !== "claude.ai" || data.apiProvider !== "firstParty")
    throw fail("billing");
  if (!plans.has(data.subscriptionType)) throw fail("plan");
  return { plan: data.subscriptionType };
}

// Reads only the CLI's own summary. The account e-mail is never kept.
async function status(options = {}) {
  try {
    return await readStatus(options);
  } catch (e) {
    if (options.signal?.aborted || e instanceof Failure) throw e;
    throw fail("signIn");
  }
}
async function readStatus(options) {
  const { spawn = spawnProcess, env = process.env, signal } = options;
  if (signal?.aborted) throw signal.reason ?? Error("Cancelled.");
  const [program, args] = (options.command ?? command)(env);
  const child = spawn(program, [...args, "auth", "status", "--json"], {
    cwd: tmpdir(),
    env: environment(env),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let text = "";
  let stopped = false;
  const stop = () => {
    stopped = true;
    child.kill();
  };
  const done = new Promise((resolve, reject) => {
    child.on("error", (e) =>
      reject(fail(e.code === "ENOENT" ? "install" : "signIn")),
    );
    child.stdout.on("data", (d) => (text += d));
    child.stderr?.resume();
    child.on("close", (code, killed) => resolve({ code, killed }));
  });
  const timer = setTimeout(stop, options.statusTimeout ?? statusTimeout);
  signal?.addEventListener("abort", stop, { once: true });
  let exit;
  try {
    exit = await done;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
  if (signal?.aborted) throw signal.reason ?? Error("Cancelled.");
  // Only a summary from a check that finished on its own counts, even when
  // complete output was buffered before a failure, timeout or kill.
  if (stopped || exit.code !== 0 || exit.killed) throw fail("signIn");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw fail("signIn");
  }
  return account(data);
}

function mediaType(data) {
  if (data.startsWith("/9j/")) return "image/jpeg";
  if (data.startsWith("UklGR")) return "image/webp";
  if (data.startsWith("R0lGOD")) return "image/gif";
  return "image/png";
}
const plain = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((part) => part?.type === "text")
          .map((part) => part.text)
          .join("\n")
      : "";

// Print mode answers one user turn. Earlier turns go in as text; only the
// newest message carries the screenshot.
function request(messages) {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => plain(m.content))
    .join("\n\n");
  const turns = messages.filter((m) => m.role !== "system");
  const last = turns.at(-1);
  if (!last) throw Error("Missing request.");
  const earlier = turns
    .slice(0, -1)
    .map(
      (m) =>
        (m.role === "assistant" ? "Assistant: " : "User: ") + plain(m.content),
    )
    .join("\n");
  const content = (last.images || []).map((data) => ({
    type: "image",
    source: { type: "base64", media_type: mediaType(data), data },
  }));
  content.push({
    type: "text",
    text:
      (earlier
        ? "Earlier in this conversation:\n" + earlier + "\n\nNow:\n"
        : "") + plain(last.content),
  });
  return {
    system: system || "You help someone use their computer. Reply briefly.",
    message: { type: "user", message: { role: "user", content } },
  };
}

async function ask(messages, options) {
  const { signal } = options;
  // Nothing starts and no request data leaves after a cancel.
  if (signal?.aborted) throw signal.reason ?? Error("Cancelled.");
  try {
    return await run(messages, options);
  } catch (e) {
    if (signal?.aborted) throw signal.reason ?? e;
    throw e instanceof Failure ? e : fail("failed");
  }
}

async function run(messages, options) {
  const {
    model,
    schema,
    signal,
    spawn = spawnProcess,
    env = process.env,
    timeout = stepTimeout,
  } = options;
  const { system, message } = request(messages);
  const [program, args] = (options.command ?? command)(env);
  // An empty folder, so nothing nearby is read as project context.
  const folder = mkdtempSync(join(tmpdir(), "opensky-claude-"));
  let closed;
  try {
    const file = join(folder, "system.txt");
    writeFileSync(file, system, { mode: 0o600 });
    if (signal?.aborted) throw signal.reason ?? Error("Cancelled.");
    const child = spawn(
      program,
      [...args, ...arguments_(model, file, schema)],
      {
        cwd: folder,
        env: environment(env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    closed = new Promise((resolve) => {
      if (child.exitCode !== null && child.exitCode !== undefined) resolve();
      child.on("close", resolve);
      child.on("error", resolve);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(message) + "\n");
    let checked = false;
    const result = await collect(
      child,
      signal,
      { timeout, exit: options.exitTimeout ?? exitTimeout },
      (event) => {
        if (event.type === "system" && event.subtype === "init") {
          checkInit(event);
          checked = true;
          return false;
        }
        if (event.type !== "result") return false;
        // Never use a reply from a run whose tools weren't checked.
        if (!checked) throw fail("tools");
        return true;
      },
    );
    if (result.is_error || result.subtype !== "success")
      throw fail(
        /usage limit|rate limit|limit reached/i.test(String(result.result))
          ? "limit"
          : "failed",
      );
    if (schema) {
      if (
        !result.structured_output ||
        typeof result.structured_output !== "object"
      )
        throw fail("failed");
      return JSON.stringify(result.structured_output);
    }
    if (typeof result.result !== "string") throw fail("failed");
    return result.result;
  } finally {
    // Windows can't remove the working folder of a running process. The
    // reply arrives just before the CLI exits, so wait briefly first.
    if (closed)
      await Promise.race([closed, new Promise((r) => setTimeout(r, 5000))]);
    try {
      rmSync(folder, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch {}
  }
}

class ClaudeCode extends LocalVision {
  constructor(key, callbacks, options = {}) {
    super(key, callbacks);
    this.options = options;
  }
  get thinking() {
    return "Asking Claude…";
  }
  // LocalVision calls this before every screenshot, so the account is checked
  // again before each frame is taken and sent, not once per request. The
  // run's init report is checked too, but only after the request has been
  // handed to the CLI, so it can reject a reply, not stop the send.
  async verify(signal) {
    await status({ ...this.options, signal });
  }
  complete(messages, point, signal, { textOnly = false } = {}) {
    return ask(messages, {
      ...this.options,
      model: this.model || models[0],
      schema: point || textOnly ? null : format,
      signal,
    });
  }
}

module.exports = {
  ClaudeCode,
  claudeModels: models,
  claudeStatus: status,
  command,
  environment,
  checkInit,
  request,
  ask,
};
