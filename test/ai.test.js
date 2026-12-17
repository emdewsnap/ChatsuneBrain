import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Ollama, aiModel, validateReaction } from "../ai.js";
import { createApp } from "../server.js";

const image = `data:image/jpeg;base64,${Buffer.from([255, 216, 255, 217]).toString("base64")}`;

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("local Ollama uses vision images and structured output; rewrites and reactions have validated shapes", async t => {
  const requests = [];
  let output = { text: "Well, that was delightfully chaotic!" };
  let responseOverride = null;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push({ path: request.url, body: JSON.parse(raw) });
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url === "/api/show" ? { capabilities: ["completion", "vision"] } :
      responseOverride ?? { done: true, message: { content: JSON.stringify(output) } }));
  });
  const ai = new Ollama(await listen(server, t));
  assert.deepEqual(await ai.status(), { model: aiModel, ready: true });
  assert.deepEqual(await ai.rewrite("That was chaotic."), output);
  output = { react: true, text: "Nice shot, show-off!", emotion: "happy" };
  const input = validateReaction({ image, previousImage: image, recent: ["That was close!"] });
  assert.deepEqual(await ai.react(input), output);
  const request = requests.at(-1).body;
  assert.equal(request.model, "gemma3:4b");
  assert.equal(request.stream, false);
  assert.equal(request.messages[1].images.length, 2);
  assert.equal(request.messages[1].images[0].startsWith("data:"), false);
  assert.ok(request.format.properties.emotion.enum.includes("happy"));
  output = { react: false, text: "", emotion: "neutral" };
  assert.equal((await ai.react(input)).react, false);
  output = { react: true, text: "THAT WAS CLOSE!!!", emotion: "surprised" };
  assert.equal((await ai.react(input)).react, false, "Repeat wording must not be spoken again.");
  output = { react: true, text: "Nice shot! Do it again!", emotion: "happy" };
  await assert.rejects(ai.react(input), /more than one sentence/);
  output = { react: true, text: "Nice shot!", emotion: "unknown" };
  await assert.rejects(ai.react(input), /invalid reaction/);
  output = { react: true, text: "x".repeat(221), emotion: "happy" };
  await assert.rejects(ai.react(input), /invalid reaction/);
  responseOverride = { done: true, message: { content: "not JSON" } };
  await assert.rejects(ai.rewrite("Hello."), /invalid JSON/);
  responseOverride = { done: true, done_reason: "length", message: { content: "{}" } };
  await assert.rejects(ai.rewrite("Hello."), /incomplete/);
});

test("invalid screenshots/history and missing local model fail explicitly", async t => {
  assert.throws(() => validateReaction({ image: "https://example.com/image", recent: [] }), /JPEG/);
  assert.throws(() => validateReaction({ image: "data:image/jpeg;base64,YWJjZA==", recent: [] }), /valid JPEG/);
  assert.throws(() => validateReaction({ image, recent: Array(6).fill("hi") }), /five recent/);
  assert.throws(() => validateReaction({ image, previousImage: "bad", recent: [] }), /JPEG/);
  const server = http.createServer((request, response) => {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "model not found" }));
  });
  const ai = new Ollama(await listen(server, t));
  await assert.rejects(ai.status(), /ollama pull gemma3:4b/);
});

async function appFixture(t) {
  const fixture = { playback: "idle", spoken: [], applied: [], reactions: 0 };
  const vts = {
    port: 8002, authenticated: true, owned: null,
    expressions: async () => ({
      modelLoaded: true, modelID: "game-model",
      expressions: [{ name: "Shock", file: "shock.exp3.json" }]
    }),
    apply: async file => { fixture.applied.push(file); }
  };
  const pog = {
    status: async () => true, playbackStatus: async () => fixture.playback,
    speak: async text => { fixture.spoken.push(text); }
  };
  const ai = {
    status: async () => ({ ready: true, model: aiModel }),
    rewrite: async text => ({ text: `Sassy: ${text}` }),
    react: async () => {
      fixture.reactions++;
      return { react: true, text: "Well, that escalated!", emotion: "surprised" };
    }
  };
  const url = await listen(createApp({ vts, pog, ai }), t);
  fixture.ai = ai;
  fixture.url = url;
  fixture.post = (endpoint, body) => fetch(`${url}/api/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  return fixture;
}

test("AI preview endpoints never speak; game analysis is limited to one attempt per 30 seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const fixture = await appFixture(t);
  const rewritten = await fixture.post("ai/rewrite", { text: "Hello." });
  assert.equal((await rewritten.json()).text, "Sassy: Hello.");
  const analyzed = await fixture.post("ai/react", { image, recent: [] });
  assert.equal((await analyzed.json()).emotion, "surprised");
  const repeated = await fixture.post("ai/react", { image, recent: [] });
  const cooldown = await repeated.json();
  assert.equal(cooldown.skipped, true);
  assert.equal(cooldown.cooldownMs, 30000);
  assert.equal(fixture.reactions, 1);
  t.mock.timers.setTime(30999);
  assert.equal((await (await fixture.post("ai/react", { image, recent: [] })).json()).cooldownMs, 1);
  assert.equal(fixture.reactions, 1);
  t.mock.timers.setTime(31000);
  assert.equal((await (await fixture.post("ai/react", { image, recent: [] })).json()).react, true);
  assert.equal(fixture.reactions, 2, "The next analysis is allowed exactly 30 seconds later.");
  assert.deepEqual(fixture.spoken, []);
  assert.deepEqual(fixture.applied, []);
  assert.equal((await fixture.post("ai/rewrite", { text: "" })).status, 400);
  assert.equal((await fixture.post("ai/react", { image: "invalid", recent: [] })).status, 400);
});

test("game reactions wait for existing speech and use the AI emotion when submitted", async t => {
  const fixture = await appFixture(t);
  fixture.playback = "playing";
  const waiting = await fixture.post("ai/react", { image, recent: [] });
  assert.equal((await waiting.json()).skipped, true);
  assert.equal(fixture.reactions, 0);
  const speech = {
    text: "Well, that escalated!", emotion: "surprised", reaction: true,
    modelID: "game-model", port: 8002, mappings: { surprised: "shock.exp3.json" }
  };
  const skipped = await fixture.post("speak", speech);
  assert.equal((await skipped.json()).skipped, true);
  assert.deepEqual(fixture.applied, []);
  fixture.playback = "idle";
  const spoken = await fixture.post("speak", speech);
  assert.equal((await spoken.json()).emotion, "surprised");
  assert.deepEqual(fixture.applied, ["shock.exp3.json"]);
  assert.deepEqual(fixture.spoken, [speech.text]);
  assert.equal((await fixture.post("speak", { ...speech, emotion: ["surprised"] })).status, 400);
});

test("stopping an AI request aborts inference and releases the AI lock without speech", async t => {
  const fixture = await appFixture(t);
  let inferenceSignal;
  fixture.ai.react = async (input, signal) => new Promise((resolve, reject) => {
    inferenceSignal = signal;
    signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
  });
  const controller = new AbortController();
  const pending = fetch(`${fixture.url}/api/ai/react`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image, recent: [] }), signal: controller.signal
  });
  const rejected = assert.rejects(pending, /abort/i);
  for (let attempt = 0; !inferenceSignal && attempt < 100; attempt++) await delay(10);
  assert.ok(inferenceSignal, "Inference should have started.");
  assert.equal((await fixture.post("ai/status", {})).status, 409);
  controller.abort();
  await rejected;
  for (let attempt = 0; !inferenceSignal.aborted && attempt < 100; attempt++) await delay(10);
  assert.equal(inferenceSignal.aborted, true);
  assert.equal((await fixture.post("ai/status", {})).status, 200);
  assert.deepEqual(fixture.spoken, []);
});
