import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { detectEmotion, suggestMappings } from "../emotion.js";
import { Pog, VTubeStudio } from "../integrations.js";
import { createApp } from "../server.js";

test("emotion detection handles mixed text, negation, and neutral input", () => {
  assert.equal(detectEmotion("Wow, that's awesome! Thank you!"), "happy");
  assert.equal(detectEmotion("I am not happy. I feel sad and lonely."), "sad");
  assert.equal(detectEmotion("I am not really angry."), "neutral");
  assert.equal(detectEmotion("How embarrassing, I'm blushing."), "embarrassed");
  assert.equal(detectEmotion("I hate this, I'm furious."), "angry");
  assert.equal(detectEmotion("Wow, I am shocked."), "surprised");
  assert.equal(detectEmotion("The meeting is at noon."), "neutral");
});

test("mapping suggestions handle camel case without matching unrelated words", () => {
  const mappings = suggestMappings([
    { name: "SuperHappy", file: "happy.exp3.json" },
    { name: "shadow", file: "shadow.exp3.json" },
    { name: "sad_eyes", file: "sad.exp3.json" }
  ]);
  assert.equal(mappings.happy, "happy.exp3.json");
  assert.equal(mappings.sad, "sad.exp3.json");
  assert.equal(mappings.angry, "");
});

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("POG preserves Unicode and query punctuation, and surfaces HTTP errors", async t => {
  let received;
  const server = http.createServer((request, response) => {
    received = new URL(request.url, "http://localhost");
    response.writeHead(received.pathname === "/skip" ? 500 : 200);
    response.end("1");
  });
  const pog = new Pog(await listen(server, t));
  const text = "Hello & welcome? + # \u3053\u3093\u306b\u3061\u306f";
  await pog.speak(text);
  assert.equal(received.pathname, "/pog");
  assert.equal(received.searchParams.get("text"), text);
  assert.equal(received.searchParams.has("voice"), false);
  await assert.rejects(pog.get("/skip"), /HTTP 500/);
});

test("POG validates playback states instead of treating errors as finished audio", async t => {
  let status = "playing";
  let statusCode = 200;
  const server = http.createServer((request, response) => {
    response.writeHead(statusCode);
    response.end(status);
  });
  const pog = new Pog(await listen(server, t));
  assert.equal(await pog.playbackStatus(), "playing");
  status = "idle";
  assert.equal(await pog.playbackStatus(), "idle");
  status = "<html>Not found</html>";
  await assert.rejects(pog.playbackStatus(), /Auto-clear requires VTS-POG/);
  statusCode = 404;
  await assert.rejects(pog.playbackStatus(), /Update VTS-POG to 2.0.56 or newer/);
});

test("VTS authenticates, renews revoked tokens, correlates replies and cleans up owned expressions", async t => {
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(ws, "listening");
  t.after(() => new Promise(resolve => {
    for (const client of ws.clients) client.terminate();
    ws.close(resolve);
  }));
  const requests = [];
  let active = false;
  ws.on("connection", socket => socket.on("message", raw => {
    const request = JSON.parse(raw);
    requests.push(request);
    let data = {};
    let messageType = request.messageType.replace(/Request$/, "Response");
    if (request.messageType === "AuthenticationRequest") data = { authenticated: request.data.authenticationToken === "new-token" };
    if (request.messageType === "AuthenticationTokenRequest") data = { authenticationToken: "new-token" };
    if (request.messageType === "ExpressionStateRequest") data = {
      modelLoaded: true, modelID: "model", expressions: [
        { name: "Happy", file: "happy.exp3.json", active },
        { name: "Hat", file: "hat.exp3.json", active: true }
      ]
    };
    if (request.messageType === "ExpressionActivationRequest") active = request.data.active;
    if (request.messageType === "BadRequest") {
      messageType = "APIError";
      data = { errorID: 123, message: "Test error" };
    }
    if (request.messageType === "SilentRequest") return;
    socket.send(JSON.stringify({ requestID: "unrelated-event", messageType: "Event", data: {} }));
    socket.send(JSON.stringify({ requestID: request.requestID, messageType, data }));
  }));
  let saved;
  const vts = new VTubeStudio({
    url: `ws://127.0.0.1:${ws.address().port}`, timeout: 1000,
    store: { load: async () => "revoked-token", save: async token => { saved = token; } }
  });
  t.after(() => vts.close());
  const state = await vts.expressions();
  assert.equal(saved, "new-token");
  await vts.apply("happy.exp3.json", state);
  await vts.apply("", await vts.expressions());
  assert.deepEqual(requests.filter(item => item.messageType === "ExpressionActivationRequest").map(item => item.data.active), [true, false]);
  await vts.apply("hat.exp3.json", state);
  assert.equal(vts.owned, null);
  await assert.rejects(vts.request("BadRequest"), /Test error/);
  await assert.rejects(vts.request("SilentRequest", {}, 20), /timed out/);
  assert.equal(vts.pending.size, 0);
  vts.close();
  await vts.connect();
  assert.equal(vts.authenticated, true);
});

test("port selection connects to the chosen instance, isolates authentication and cancels old cleanup", async t => {
  const instances = [];
  for (let index = 0; index < 2; index++) {
    const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(ws, "listening");
    t.after(() => new Promise(resolve => {
      for (const client of ws.clients) client.terminate();
      ws.close(resolve);
    }));
    const instance = { port: ws.address().port, requests: [] };
    instances.push(instance);
    ws.on("connection", socket => socket.on("message", raw => {
      const request = JSON.parse(raw);
      instance.requests.push(request);
      let data = {};
      if (request.messageType === "AuthenticationRequest") {
        data = { authenticated: request.data.authenticationToken === `token-${instance.port}` };
      } else if (request.messageType === "AuthenticationTokenRequest") {
        data = { authenticationToken: `token-${instance.port}` };
      } else if (request.messageType === "ExpressionStateRequest") {
        data = {
          modelLoaded: true, modelID: "same-model", modelName: `Instance ${index}`,
          expressions: [{ name: "Happy", file: "happy.exp3.json", active: false }]
        };
      }
      socket.send(JSON.stringify({
        requestID: request.requestID, messageType: request.messageType.replace(/Request$/, "Response"), data
      }));
    }));
  }
  const [first, second] = instances;
  const tokens = new Map([[first.port, `token-${first.port}`]]);
  const loadedPorts = [];
  const vts = new VTubeStudio({
    store: {
      load: async port => { loadedPorts.push(port); return tokens.get(port); },
      save: async (token, port) => tokens.set(port, token)
    }
  });
  t.after(() => vts.close());
  let finishOldCheck;
  let spoken = 0;
  const pog = {
    status: async () => true,
    speak: async () => { spoken++; },
    playbackStatus: () => new Promise(resolve => { finishOldCheck = resolve; })
  };
  const url = await listen(createApp({ vts, pog }), t);
  const post = (endpoint, body) => fetch(`${url}/api/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const connected = await post("connect", { port: first.port });
  assert.equal(connected.status, 200);
  assert.equal((await connected.json()).port, first.port);
  assert.equal((await (await fetch(`${url}/api/status`)).json()).vtsPort, first.port);
  for (const port of [0, -1, 65536, 1.5, "8001", null]) {
    assert.equal((await post("connect", { port })).status, 400);
    assert.equal(vts.port, first.port, "Invalid ports must not alter the active connection.");
    assert.equal(vts.authenticated, true);
  }
  assert.equal((await post("speak", {
    text: "Happy!", modelID: "same-model", mappings: { happy: "happy.exp3.json" }, port: first.port
  })).status, 200);
  await waitFor(() => finishOldCheck);
  assert.equal(vts.owned.file, "happy.exp3.json");
  const switched = await post("connect", { port: second.port });
  assert.equal(switched.status, 200);
  assert.equal((await switched.json()).port, second.port);
  assert.equal(vts.owned, null);
  assert.deepEqual(loadedPorts, [first.port, second.port]);
  assert.equal(tokens.get(second.port), `token-${second.port}`);
  assert.equal(second.requests.filter(request => request.messageType === "AuthenticationTokenRequest").length, 1);
  finishOldCheck("stopping");
  await delay(1800);
  assert.equal(second.requests.filter(request => request.messageType === "ExpressionActivationRequest").length, 0);
  assert.equal((await post("speak", {
    text: "Happy!", modelID: "same-model", mappings: { happy: "happy.exp3.json" }, port: first.port
  })).status, 400);
  assert.equal((await post("reset", { port: first.port })).status, 400);
  assert.equal(spoken, 1, "A stale panel must not submit speech to a different instance.");
  assert.equal((await post("connect", { port: second.port })).status, 200);
  assert.deepEqual(loadedPorts, [first.port, second.port], "Refreshing the same port must retain its authenticated connection.");
  vts.setPort(80);
  assert.equal(vts.port, 80, "URL normalization must not turn a valid port 80 into port 0.");
  assert.equal(vts.setPort(80), false);
});

test("HTTP app submits emotion before speech and rejects stale models, unavailable expressions and foreign origins", async t => {
  const actions = [];
  const vts = {
    authenticated: true,
    expressions: async () => ({
      modelLoaded: true, modelName: "Test", modelID: "model",
      expressions: [{ name: "Happy", file: "happy.exp3.json" }]
    }),
    apply: async file => {
      if (file && file !== "happy.exp3.json") throw new Error("Expression unavailable");
      actions.push(["expression", file]);
    }
  };
  let failSpeech = false;
  const pog = {
    status: async () => true,
    speak: async text => {
      if (failSpeech) throw new Error("Speech failed");
      actions.push(["speech", text]);
    }
  };
  const url = await listen(createApp({ vts, pog }), t);
  const post = (body, origin) => fetch(`${url}/api/speak`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body)
  });
  const body = { text: "Happy & excited!", modelID: "model", mappings: { happy: "happy.exp3.json" } };
  const response = await post(body);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).emotion, "happy");
  assert.deepEqual(actions, [["expression", "happy.exp3.json"], ["speech", body.text]]);
  actions.length = 0;
  assert.equal((await post({ ...body, modelID: "old" })).status, 400);
  assert.equal((await post({ ...body, mappings: { happy: "missing" } })).status, 400);
  assert.equal((await post(body, "https://foreign.example")).status, 403);
  assert.equal((await post({ ...body, text: " " })).status, 400);
  assert.equal(actions.length, 0);
  failSpeech = true;
  const failure = await post(body);
  assert.match((await failure.json()).error, /Expression was updated, but speech submission failed/);
  for (const asset of ["/", "/app.js", "/emotion.js", "/style.css"]) {
    assert.equal((await fetch(`${url}${asset}`)).status, 200);
  }
});

async function waitFor(predicate) {
  const deadline = Date.now() + 4000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, "Timed out waiting for playback monitoring.");
    await delay(20);
  }
}

async function cleanupFixture(t) {
  const fixture = { playback: "idle", observed: [], cleared: [], modelID: "model" };
  const vts = {
    authenticated: true,
    owned: null,
    expressions: async () => ({
      modelLoaded: true, modelID: fixture.modelID,
      expressions: [{ name: "Happy", file: "happy.exp3.json" }]
    }),
    apply: async file => {
      if (file) vts.owned = { modelID: fixture.modelID, file };
      else {
        fixture.cleared.push(Date.now());
        vts.owned = null;
      }
    }
  };
  const pog = {
    status: async () => true,
    speak: async () => {},
    playbackStatus: async () => {
      if (fixture.readPlayback) return fixture.readPlayback();
      if (fixture.playback instanceof Error) throw fixture.playback;
      fixture.observed.push({ status: fixture.playback, time: Date.now() });
      return fixture.playback;
    }
  };
  const url = await listen(createApp({ vts, pog }), t);
  fixture.post = async (endpoint = "speak") => {
    const response = await fetch(`${url}/api/${endpoint}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Happy!", modelID: fixture.modelID, mappings: { happy: "happy.exp3.json" } })
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  fixture.status = async () => (await fetch(`${url}/api/status`)).json();
  return fixture;
}

test("auto-clear waits for actual processing and 1.5 seconds after playback, restarting on more audio", async t => {
  const fixture = await cleanupFixture(t);
  await fixture.post();
  await delay(500);
  assert.equal(fixture.cleared.length, 0, "Initial idle must not clear speech still waiting to start.");
  fixture.playback = "waitingTTS";
  await waitFor(() => fixture.observed.some(item => item.status === "waitingTTS"));
  fixture.playback = "playing";
  await waitFor(() => fixture.observed.some(item => item.status === "playing"));
  fixture.observed.length = 0;
  fixture.playback = "idle";
  await waitFor(() => fixture.observed.some(item => item.status === "idle"));
  await delay(700);
  assert.equal(fixture.cleared.length, 0, "Do not clear immediately after speech.");
  fixture.playback = "playing";
  await waitFor(() => fixture.observed.some(item => item.status === "playing"));
  fixture.observed.length = 0;
  fixture.playback = "stopping";
  await waitFor(() => fixture.observed.some(item => item.status === "stopping"));
  const finishedAt = fixture.observed[0].time;
  await waitFor(() => fixture.cleared.length === 1);
  assert.ok(fixture.cleared[0] - finishedAt >= 1500, "Clear must wait the full 1.5 seconds after the last audio.");
});

test("a new submission cancels even an in-flight old playback check, and manual reset cancels monitoring", async t => {
  const fixture = await cleanupFixture(t);
  let finishOldCheck;
  fixture.readPlayback = () => new Promise(resolve => { finishOldCheck = resolve; });
  await fixture.post();
  await waitFor(() => finishOldCheck);
  fixture.readPlayback = null;
  fixture.playback = "playing";
  await fixture.post();
  finishOldCheck("stopping");
  await delay(1800);
  assert.equal(fixture.cleared.length, 0, "An old monitor must not clear the new expression.");
  await fixture.post("reset");
  fixture.playback = "stopping";
  await delay(1800);
  assert.equal(fixture.cleared.length, 1, "Manual reset must cancel further auto-clear.");
});

test("auto-clear does not change a different model and reports monitoring errors in panel status", async t => {
  const fixture = await cleanupFixture(t);
  fixture.playback = "stopping";
  await fixture.post();
  fixture.modelID = "other-model";
  await delay(1800);
  assert.equal(fixture.cleared.length, 0);
  fixture.playback = new Error("Playback API unavailable");
  await fixture.post();
  await waitFor(async () => (await fixture.status()).error?.includes("Playback API unavailable"));
  assert.match((await fixture.status()).error, /Use Clear my expression to reset manually/);
});
