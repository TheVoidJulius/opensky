const { conversation } = require("./conversation");
const { LocalCommands, validate, tool } = require("./commands");
const { pointTarget } = require("./controls/map");
const { instructions } = require("./realtime");

const { Speech } = require("./speech");
const {
  endpoint,
  ready,
  studioModel,
  verifyOllama,
  transcribe,
  timeoutError,
} = require("./local-services");
const modelTimeout = 120000;
const format = {
  type: "object",
  properties: {
    answer: {
      type: "string",
      description: "Brief final answer. Empty while acting.",
    },
    steps: { ...tool.parameters.properties.steps, minItems: 0 },
  },
  required: ["answer", "steps"],
  additionalProperties: false,
};

// A point request can only draw a label. Never turn a guessed position into a click.
function marker(content, text) {
  const match =
    /^\[\s*(?:\(\s*(\d{1,4})\s*,\s*(\d{1,4})\s*\)|(\d{1,4})\s*,\s*(\d{1,4}))\s*\]$/.exec(
      content.trim(),
    );
  if (!match) throw Error("I couldn’t locate that control.");
  return validate([
    {
      action: "label",
      text,
      x: Number(match[1] ?? match[3]),
      y: Number(match[2] ?? match[4]),
    },
  ]);
}

class LocalVision {
  constructor(_, callbacks, request = fetch) {
    Object.assign(this, callbacks);
    this.shortcuts ??= new LocalCommands();
    this.request = request;
    this.history = [];
    this.rate = 16000;
    this.speech = new Speech(
      () => {
        this.interrupt();
        this.status("Listening…");
      },
      (audio, pending) => this.ask(null, audio, pending),
      this.prepare,
      this.rate,
    );
    this.speech.useLocalTranscription(
      (audio, signal) =>
        transcribe(audio, this.request, signal, this.language, this.tr),
      this.partial && ((text) => this.partial(text)),
    );
  }
  get thinking() {
    return "Thinking locally…";
  }
  voiceReady() {
    return ready("whisper", this.request);
  }
  // Subclasses that reach a different backend check it here instead.
  async verify(signal) {
    if (this.provider !== "studio")
      return verifyOllama(this.model, this.request, signal);
    if ((await studioModel(this.request, signal)) !== this.model)
      throw Error(
        "The Studio model changed. Refresh your connection in Settings.",
      );
  }
  audio(bytes) {
    if (this.closed) return;
    this.speech.push(bytes);
  }
  async complete(messages, point, signal, { textOnly = false } = {}) {
    const studio = this.provider === "studio";
    const url = studio
      ? endpoint("studio") + "/v1/chat/completions"
      : endpoint("ollama") + "/api/chat";
    const common = { model: this.model, stream: false, messages };
    const body = studio
      ? {
          ...common,
          temperature: 0,
          max_tokens: point ? 80 : 384,
          chat_template_kwargs: { enable_thinking: false },
        }
      : {
          ...common,
          ...(point || textOnly ? {} : { format }),
          // Thinking models (qwen3.5) would spend the token budget reasoning
          // and return no answer. Models without thinking accept false.
          think: false,
          options: { temperature: 0, num_predict: point ? 80 : 384 },
        };
    const response = await this.request(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(modelTimeout)]),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch((error) => {
      throw timeoutError(
        error,
        signal,
        modelTimeout,
        "The local model took more than {seconds} seconds to reply. Try a smaller model or a shorter request.",
        this.tr,
      );
    });
    if (!response.ok)
      throw Error(
        (studio ? "MonstarX Studio" : "Ollama") +
          " returned " +
          response.status +
          ". Check your vision model and context length.",
      );
    let data;
    try {
      data = await response.json();
    } catch {
      throw Error("Invalid local model response.");
    }
    const choice = data?.choices?.[0];
    const message = studio ? choice?.message : data?.message;
    if (typeof message?.content !== "string")
      throw Error("Missing local model response.");
    // A token limit can leave parseable JSON or coordinates. Older servers
    // may omit completion metadata on non-streaming replies.
    const reason = studio ? choice.finish_reason : data.done_reason;
    if (
      (!studio && data.done !== undefined && data.done !== true) ||
      (reason !== undefined && reason !== "stop")
    )
      throw Error("The local model stopped before finishing its reply.");
    return message.content;
  }
  async ask(text, audio, pending) {
    if (this.closed) return;
    this.round?.abort();
    const round = (this.round = pending?.controller ?? new AbortController());
    const { signal } = round;
    try {
      if (audio) {
        this.arm();
        this.status("Transcribing locally…");
        text = await this.speech.transcript(audio, signal, pending);
        if (signal.aborted) return;
        if (text) this.partial?.(text);
        if (!text) return this.done("Listening…");
        const workflow = this.workflow?.(text);
        if (workflow) {
          const result = await workflow;
          if (!signal.aborted) this.done(result);
          return;
        }
        const step = this.shortcuts.match(text, this.language);
        const numbered = this.numbers?.(text);
        if (numbered) {
          const result = await numbered;
          if (!signal.aborted) this.done(result);
          return;
        }
        if (step) {
          const result = await this.act(validate([step]), true);
          if (signal.aborted) return;
          this.shortcuts.completed(step);
          this.done(result || "Done · " + text);
          return;
        }
      }
      if (audio && this.point && (await this.point(text))) {
        if (!signal.aborted) this.done("Marked");
        return;
      }
      if (signal.aborted) return;
      const target = pointTarget(text, this.language, 160)?.label;
      const studio = this.provider === "studio";
      const dialogue =
        !target && conversation(text, this.history, this.preferences);
      const messages =
        dialogue ||
        (target
          ? []
          : [
              {
                role: "system",
                content:
                  instructions +
                  ' Reply with JSON only, {"answer":"short final answer","steps":[]} or {"answer":"","steps":[{"action":"scroll","dy":600}]}. ' +
                  (studio
                    ? "Follow this schema: " + JSON.stringify(format)
                    : "") +
                  " Preferences: " +
                  this.preferences,
              },
              ...this.history,
            ]);
      let rejected = false,
        acted = false,
        retry;
      for (let i = 0; i < 20; i++) {
        this.arm();
        this.status(dialogue ? this.thinking : "Looking…");
        await this.verify(signal);
        if (signal.aborted) return;
        if (dialogue) {
          const answer = await this.complete(messages, false, signal, {
            textOnly: true,
          });
          if (signal.aborted) return;
          if (!answer.trim()) throw Error("Missing local model response.");
          return this.answer(text, answer);
        }
        const frame = await this.frame();
        if (signal.aborted) return;
        if (
          typeof frame !== "string" ||
          !frame.startsWith("data:image/") ||
          !frame.includes(",")
        )
          throw Error("Missing screen image.");
        const hint = this.observe && (await this.observe(frame));
        if (signal.aborted) return;
        const prompt = target
          ? "Point to the center of the " +
            target +
            " in this screenshot. Return only one [x,y] pair, normalized from 0 to 1000 with origin at the top left. No explanation or markdown."
          : retry ||
            (i ? "Here is the updated screen. Continue only if needed." : text);
        retry = undefined;
        const annotated = hint ? hint + "\n" + prompt : prompt;
        messages.push(
          studio
            ? {
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: frame } },
                  { type: "text", text: annotated },
                ],
              }
            : {
                role: "user",
                content: annotated,
                images: [frame.split(",")[1]],
              },
        );
        this.status(this.thinking);
        const content = await this.complete(messages, !!target, signal);
        if (signal.aborted) return;
        if (target) {
          await this.act(marker(content, target));
          if (!signal.aborted) this.done("Marked · " + target);
          return;
        }
        let reply;
        try {
          reply = JSON.parse(content);
        } catch {
          throw Error(
            "The local model didn’t return valid JSON. Try a shorter request or a different model.",
          );
        }
        const { answer, steps } = reply ?? {};
        if (!Array.isArray(steps) || typeof answer !== "string")
          throw Error("Invalid model response.");
        if (!steps.length) {
          if (!acted && !answer.trim())
            throw Error("Missing local model response.");
          return this.answer(text, answer);
        }
        messages[messages.length - 1] = { role: "user", content: prompt };
        messages.push({ role: "assistant", content });
        let checked;
        try {
          checked = validate(steps);
        } catch (e) {
          // Small local models often misname an app or a key. Nothing ran yet,
          // so say why once and let the model correct the batch.
          if (rejected) throw e;
          rejected = true;
          retry =
            "Opensky rejected those steps before running them: " +
            e.message +
            ". Nothing changed on screen. Reply again for the same request and follow the schema exactly.";
          continue;
        }
        const result = await this.act(checked);
        if (signal.aborted) return;
        acted = true;
        if (result) messages.push({ role: "user", content: result });
      }
      throw Error("Paused after 20 steps. Ask to continue.");
    } catch (e) {
      if (!signal.aborted)
        this.fail(
          e.message === "fetch failed"
            ? "Check your local server and try again."
            : e.message,
        );
    }
  }
  answer(text, answer) {
    this.history = [
      ...this.history,
      { role: "user", content: text },
      { role: "assistant", content: answer },
    ].slice(-8);
    this.done(answer || "Done");
  }
  interrupt() {
    this.round?.abort();
    this.speech.reset();
    this.cancel();
  }
  close() {
    this.closed = true;
    this.round?.abort();
    this.speech.reset();
    this.history = [];
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = LocalVision;
module.exports.format = format;
