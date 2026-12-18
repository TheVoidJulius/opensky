const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { existsSync, readFileSync } = require("node:fs");
const {
  ClaudeCode,
  environment,
  checkInit,
  request,
  ask,
  claudeStatus,
} = require("../app/claude-code");

const init = (extra = {}) => ({
  type: "system",
  subtype: "init",
  tools: ["StructuredOutput"],
  mcp_servers: [],
  apiKeySource: "none",
  plugins: [{ name: "builtin-helper", path: "builtin" }],
  ...extra,
});
const result = (extra = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: '{"answer":"Red","steps":[]}',
  structured_output: { answer: "Red", steps: [] },
  ...extra,
});

// A stand-in for the claude CLI. It records what it was given and prints
// the scripted stream-json lines once the request arrives on stdin.
function fakeClaude(lines, calls = []) {
  return (program, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      setImmediate(() => child.emit("close", 1));
    };
    const call = { program, args, options, child, input: "" };
    const system = args[args.indexOf("--system-prompt-file") + 1];
    if (args.includes("--system-prompt-file"))
      call.system = readFileSync(system, "utf8");
    call.folder = options.cwd;
    calls.push(call);
    child.stdin.on("data", (d) => (call.input += d));
    child.stdin.on("end", () => {
      for (const line of lines) {
        if (child.killed) return;
        child.stdout.write(JSON.stringify(line) + "\n");
      }
      child.stdout.end();
      setTimeout(() => {
        if (child.killed) return;
        child.exitCode = 0;
        child.emit("close", 0);
      }, 20);
    });
    return child;
  };
}
const command = () => ["claude-test", []];

test("Claude Code gets a small environment without API keys", () => {
  const env = environment({
    PATH: "/bin",
    HOME: "/home/test",
    Path: "C:\\bin",
    ANTHROPIC_API_KEY: "sk-ant-test-synthetic",
    OPENAI_API_KEY: "sk-test-synthetic",
    OPENROUTER_API_KEY: "sk-or-test-synthetic",
    CLAUDE_CODE_OAUTH_TOKEN: "synthetic-token",
    ELECTRON_RUN_AS_NODE: "1",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/test", Path: "C:\\bin" });
});

test("Claude Code runs with every built-in tool and MCP server off", async () => {
  const calls = [];
  const reply = await ask(
    [
      { role: "system", content: "Opensky instructions" },
      { role: "user", content: "earlier" },
      { role: "assistant", content: "{}" },
      { role: "user", content: "what color?", images: ["iVBORw0KGgo="] },
    ],
    {
      model: "sonnet",
      schema: { type: "object" },
      command,
      env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant-test-synthetic" },
      spawn: fakeClaude([init(), result()], calls),
    },
  );
  assert.deepEqual(JSON.parse(reply), { answer: "Red", steps: [] });
  const [{ args, options, input, system, folder }] = calls;
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.equal(flag("--tools"), "");
  assert.equal(flag("--setting-sources"), "");
  assert.equal(flag("--permission-mode"), "dontAsk");
  assert.equal(flag("--permission-prompts"), "none");
  assert.equal(flag("--model"), "sonnet");
  for (const name of [
    "-p",
    "--strict-mcp-config",
    "--safe-mode",
    "--disable-slash-commands",
    "--no-session-persistence",
  ])
    assert.ok(args.includes(name), name);
  assert.ok(!args.includes("--mcp-config"));
  assert.ok(!args.includes("--bare"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(system, "Opensky instructions");
  assert.ok(!existsSync(folder), "the temporary folder is removed");
  const sent = JSON.parse(input);
  assert.equal(sent.message.content[0].type, "image");
  assert.equal(sent.message.content[0].source.media_type, "image/png");
  assert.match(
    sent.message.content[1].text,
    /User: earlier[\s\S]*what color\?$/,
  );
});

test("Claude Code fails closed when the CLI loads a tool, MCP server or plugin", async () => {
  for (const [label, extra] of [
    ["a built-in tool", { tools: ["StructuredOutput", "Bash"] }],
    ["an MCP server", { mcp_servers: [{ name: "x", status: "connected" }] }],
    ["a user plugin", { plugins: [{ name: "hooks", path: "/home/plugins" }] }],
    ["missing tools", { tools: undefined }],
  ]) {
    const calls = [];
    await assert.rejects(
      ask([{ role: "user", content: "click" }], {
        model: "sonnet",
        schema: { type: "object" },
        command,
        env: {},
        spawn: fakeClaude([init(extra), result()], calls),
      }),
      /tools Opensky can’t allow/,
      label,
    );
    assert.ok(calls[0].child.killed, label + " stops the CLI");
  }
});

test("Claude Code never uses a reply that arrives before the tool report", async () => {
  await assert.rejects(
    ask([{ role: "user", content: "click" }], {
      model: "sonnet",
      schema: { type: "object" },
      command,
      env: {},
      spawn: fakeClaude([result(), init()]),
    }),
    /tools Opensky can’t allow/,
  );
});

test("Claude Code reports plan limits and other CLI errors", async () => {
  await assert.rejects(
    ask([{ role: "user", content: "hi" }], {
      model: "sonnet",
      command,
      env: {},
      spawn: fakeClaude([
        init(),
        result({
          subtype: "success",
          is_error: true,
          result: "Claude usage limit reached.",
        }),
      ]),
    }),
    /usage limit/,
  );
});

test("Claude Code sign-in check reads only whether the CLI is signed in", async () => {
  const status = (data) => () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.end(JSON.stringify(data));
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
  assert.deepEqual(
    await claudeStatus({
      command,
      env: {},
      spawn: status({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "pro",
        email: "a@b.test",
      }),
    }),
    { plan: "pro" },
  );
  await assert.rejects(
    claudeStatus({ command, env: {}, spawn: status({ loggedIn: false }) }),
    /sign in with your Claude account/,
  );
});

test("Claude Code turns a screenshot step into desktop steps Opensky validates", async () => {
  const steps = [{ action: "scroll", dy: 600 }];
  const lines = (structured) => [
    init(),
    result({ structured_output: structured }),
  ];
  const replies = [
    lines({ answer: "", steps }),
    lines({ answer: "Scrolled", steps: [] }),
  ];
  const calls = [];
  const acted = [];
  const done = [];
  const errors = [];
  const client = new ClaudeCode(
    null,
    {
      provider: "claude",
      model: "sonnet",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,/9j/AAAA",
      act: async (checked) => acted.push(checked),
      done: (text) => done.push(text),
      error: (text) => errors.push(text),
    },
    {
      command,
      env: {},
      spawn: (...args) => {
        if (args[1].includes("auth"))
          return (() => {
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.kill = () => {};
            setImmediate(() => {
              child.stdout.end(
                JSON.stringify({
                  loggedIn: true,
                  authMethod: "claude.ai",
                  apiProvider: "firstParty",
                  subscriptionType: "max",
                }),
              );
              setImmediate(() => child.emit("close", 0));
            });
            return child;
          })();
        return fakeClaude(replies.shift(), calls)(...args);
      },
    },
  );
  await client.ask("scroll down");
  assert.deepEqual(errors, []);
  assert.deepEqual(done, ["Scrolled"]);
  assert.equal(acted.length, 1);
  assert.equal(acted[0][0].action, "scroll");
  assert.equal(
    JSON.parse(calls[0].input).message.content[0].source.media_type,
    "image/jpeg",
  );
});

test("Claude Code request keeps only the newest screenshot", () => {
  const { system, message } = request([
    { role: "user", content: "first" },
    { role: "user", content: "second", images: ["UklGRgAA"] },
  ]);
  assert.match(system, /computer/);
  assert.equal(message.message.content.length, 2);
  assert.equal(message.message.content[0].source.media_type, "image/webp");
  checkInit(init());
});

test("Claude Code stops the CLI when the request is cancelled", async () => {
  const calls = [];
  const controller = new AbortController();
  const spawn = (...args) => {
    const child = fakeClaude([], calls)(...args);
    // Never answers: only the abort can end this run.
    child.stdin.removeAllListeners("end");
    return child;
  };
  const pending = ask([{ role: "user", content: "wait" }], {
    model: "sonnet",
    command,
    env: {},
    spawn,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(Error("Cancelled.")), 10);
  await assert.rejects(pending, /Cancelled/);
  assert.ok(calls[0].child.killed);
});

// Regression tests from the review on #171.
function fakeRun(lines, { exit = 0, hang = false, stderr = "" } = {}, calls) {
  return (program, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      setImmediate(() => {
        child.exitCode = 1;
        child.emit("close", 1);
      });
    };
    const call = { program, args, options, child, input: "", writes: 0 };
    calls?.push(call);
    child.stdin.on("data", (d) => {
      call.writes++;
      call.input += d;
    });
    child.stdin.on("end", () => {
      if (stderr) child.stderr.write(stderr);
      for (const line of lines) child.stdout.write(JSON.stringify(line) + "\n");
      if (hang) return;
      child.stdout.end();
      setTimeout(() => {
        if (child.killed) return;
        child.exitCode = exit;
        child.emit("close", exit);
      }, 20);
    });
    return child;
  };
}
const subscription = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "pro",
};
function statusRun(data) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.end(typeof data === "string" ? data : JSON.stringify(data));
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
}
// A ClaudeCode session whose sign-in check and print runs are both fake.
function session({ account = subscription, runs = [] } = {}) {
  const seen = { frames: 0, acted: [], errors: [], done: [], calls: [] };
  const client = new ClaudeCode(
    null,
    {
      provider: "claude",
      model: "sonnet",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => {
        seen.frames++;
        return "data:image/png;base64,iVBORw0KGgo=";
      },
      act: async (checked) => seen.acted.push(checked),
      done: (text) => seen.done.push(text),
      error: (text) => seen.errors.push(text),
    },
    {
      command,
      env: {},
      exitTimeout: 50,
      spawn: (...args) =>
        args[1].includes("auth")
          ? statusRun(account)()
          : (runs.shift() ?? fakeRun([init(), result()]))(...args),
    },
  );
  const original = client.options.spawn;
  client.options.spawn = (...args) => {
    if (!args[1].includes("auth")) seen.calls.push(args);
    return original(...args);
  };
  return { client, seen };
}
const plan = result({
  structured_output: { answer: "", steps: [{ action: "scroll", dy: 600 }] },
});

test("Claude Code never acts on a plan followed by an error result", async () => {
  const { client, seen } = session({
    runs: [
      fakeRun([
        init(),
        plan,
        result({ is_error: true, subtype: "error_during_execution" }),
      ]),
    ],
  });
  await client.ask("scroll down");
  assert.equal(seen.acted.length, 0);
  assert.equal(seen.errors.length, 1);
});

test("Claude Code never acts on a plan from a run that exits with an error", async () => {
  const { client, seen } = session({
    runs: [fakeRun([init(), plan], { exit: 1 })],
  });
  await client.ask("scroll down");
  assert.equal(seen.acted.length, 0);
  assert.equal(seen.errors.length, 1);
});

test("Claude Code stops a CLI that hangs after its result", async () => {
  const calls = [];
  await assert.rejects(
    ask([{ role: "user", content: "hi" }], {
      model: "sonnet",
      command,
      env: {},
      exitTimeout: 50,
      spawn: fakeRun([init(), result()], { hang: true }, calls),
    }),
  );
  assert.ok(calls[0].child.killed);
});

test("Claude Code refuses API-key, unknown and missing sign-ins before any capture", async () => {
  for (const account of [
    { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" },
    { ...subscription, authMethod: "something-new" },
    { ...subscription, apiProvider: "bedrock" },
    { ...subscription, subscriptionType: undefined },
    { loggedIn: true },
    "not json",
  ]) {
    const { client, seen } = session({ account });
    await client.ask("scroll down");
    assert.equal(seen.frames, 0, JSON.stringify(account));
    assert.equal(seen.calls.length, 0, JSON.stringify(account));
    assert.equal(seen.errors.length, 1, JSON.stringify(account));
  }
});

test("Claude Code rejects a run that reports an API key source", async () => {
  await assert.rejects(
    ask([{ role: "user", content: "hi" }], {
      model: "sonnet",
      command,
      env: {},
      spawn: fakeRun([init({ apiKeySource: "ANTHROPIC_API_KEY" }), result()]),
    }),
  );
});

test("Claude Code keeps CLI diagnostics out of the bar", async () => {
  const secret = "/home/synthetic-user/.private/diagnostic-7f3a";
  for (const run of [
    fakeRun([init()], { exit: 1, stderr: "Error: open " + secret + "\n" }),
    fakeRun([
      init(),
      result({ is_error: true, result: "Failed reading " + secret }),
    ]),
  ]) {
    const { client, seen } = session({ runs: [run] });
    await client.ask("scroll down");
    assert.equal(seen.errors.length, 1);
    assert.ok(!seen.errors[0].includes("synthetic-user"), seen.errors[0]);
    assert.ok(seen.errors[0].length < 160);
  }
});

test("Claude Code sends nothing when the request is already cancelled", async () => {
  const calls = [];
  const controller = new AbortController();
  controller.abort(Error("Cancelled."));
  await assert.rejects(
    ask([{ role: "user", content: "hi", images: ["iVBORw0KGgo="] }], {
      model: "sonnet",
      command,
      env: {},
      signal: controller.signal,
      spawn: fakeRun([init(), result()], {}, calls),
    }),
  );
  assert.equal(calls.length, 0);
});

// Regression tests from the second review on #171.
function statusProcess(data, { exit = 0, signal = null, hang = false } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      setImmediate(() => child.emit("close", null, "SIGTERM"));
    };
    setImmediate(() => {
      // The summary is always complete before the process ends.
      child.stdout.write(JSON.stringify(data));
      child.stdout.end();
      if (hang) return;
      setImmediate(() => {
        child.exitCode = exit;
        child.emit("close", exit, signal);
      });
    });
    return child;
  };
}
// Counts captures and print-mode launches around a scripted sign-in check.
function counted(statuses, runs = []) {
  const seen = { frames: 0, launches: 0, acted: [], errors: [], done: [] };
  const client = new ClaudeCode(
    null,
    {
      provider: "claude",
      model: "sonnet",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => {
        seen.frames++;
        return "data:image/png;base64,iVBORw0KGgo=";
      },
      act: async (checked) => {
        seen.acted.push(checked);
      },
      done: (text) => seen.done.push(text),
      error: (text) => seen.errors.push(text),
    },
    {
      command,
      env: {},
      exitTimeout: 50,
      statusTimeout: 50,
      spawn: (...args) => {
        if (args[1].includes("auth")) return statuses.shift()(...args);
        seen.launches++;
        return (runs.shift() ?? fakeRun([init(), result()]))(...args);
      },
    },
  );
  return { client, seen };
}

test("Claude Code ignores a valid sign-in summary from a failed status check", async () => {
  for (const [label, options] of [
    ["nonzero exit", { exit: 1 }],
    ["signal termination", { exit: null, signal: "SIGKILL" }],
    ["timeout", { hang: true }],
  ]) {
    const { client, seen } = counted([statusProcess(subscription, options)]);
    await client.ask("scroll down");
    assert.equal(seen.frames, 0, label);
    assert.equal(seen.launches, 0, label);
    assert.equal(seen.errors.length, 1, label);
  }
});

test("Claude Code checks the account again before every new screenshot", async () => {
  const { client, seen } = counted(
    [statusProcess(subscription), statusProcess({ loggedIn: false })],
    [fakeRun([init(), plan])],
  );
  await client.ask("scroll down");
  assert.equal(seen.acted.length, 1);
  assert.equal(seen.frames, 1);
  assert.equal(seen.launches, 1);
  assert.equal(seen.errors.length, 1);
});
