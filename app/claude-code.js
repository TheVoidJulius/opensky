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
const signIn =
  "Run claude in a terminal and sign in with your Claude account, then click Refresh.";
const install =
  "Install Claude Code, sign in with your Claude account, then reopen Settings.";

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
  throw Error(install);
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
    throw Error(
      "Claude Code started with tools Opensky can’t allow. Update Claude Code and try again.",
    );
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

function collect(child, signal, timeout, onLine) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const errors = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error && child.exitCode === null) child.kill();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(signal.reason ?? Error("Cancelled."));
    const timer = setTimeout(
      () =>
        finish(
          Error(
            "Claude Code took more than " +
              timeout / 1000 +
              " seconds to reply. Try a shorter request.",
          ),
        ),
      timeout,
    );
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (e) => finish(e.code === "ENOENT" ? Error(install) : e));
    child.stderr?.on("data", (d) => errors.push(String(d)));
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (settled || !line.trim()) return;
      try {
        const value = onLine(line);
        if (value !== undefined) finish(null, value);
      } catch (e) {
        finish(e);
      }
    });
    child.on("close", (code) =>
      finish(
        Error(
          errors.join("").trim().split("\n").pop()?.slice(0, 200) ||
            "Claude Code stopped (" + code + ") before replying.",
        ),
      ),
    );
  });
}

// Reads only the CLI's own summary. The account e-mail is never kept.
async function status(options = {}) {
  const { spawn = spawnProcess, env = process.env } = options;
  const [program, args] = (options.command ?? command)(env);
  const child = spawn(program, [...args, "auth", "status", "--json"], {
    cwd: tmpdir(),
    env: environment(env),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let text = "";
  const done = new Promise((resolve, reject) => {
    child.on("error", (e) => reject(e.code === "ENOENT" ? Error(install) : e));
    child.stdout.on("data", (d) => (text += d));
    child.on("close", resolve);
  });
  const timer = setTimeout(() => child.kill(), statusTimeout);
  try {
    await done;
  } finally {
    clearTimeout(timer);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw Error(signIn);
  }
  if (data?.loggedIn !== true) throw Error(signIn);
  return { plan: typeof data.planTier === "string" ? data.planTier : "" };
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
    const result = await collect(child, signal, timeout, (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === "system" && event.subtype === "init") {
        checkInit(event);
        checked = true;
        return;
      }
      if (event.type !== "result") return;
      // Never use a reply from a run whose tools weren't checked.
      if (!checked) throw Error("Claude Code didn’t report its tools.");
      return event;
    });
    if (result.is_error || result.subtype !== "success")
      throw Error(
        (typeof result.result === "string" &&
          result.result.trim().slice(0, 200)) ||
          "Claude Code couldn’t finish this request.",
      );
    if (schema) {
      if (
        !result.structured_output ||
        typeof result.structured_output !== "object"
      )
        throw Error("Claude Code didn’t return a structured reply.");
      return JSON.stringify(result.structured_output);
    }
    if (typeof result.result !== "string")
      throw Error("Missing Claude Code response.");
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
  async verify() {
    // Checked once per session. A later sign-out shows up as a failed reply.
    this.signedIn ??= status(this.options).catch((e) => {
      this.signedIn = undefined;
      throw e;
    });
    await this.signedIn;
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
