import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectEmotion, emotions, suggestMappings } from "./emotion.js";
import { Pog, VTubeStudio, tokenStore } from "./integrations.js";
import { Ollama, validateReaction, validateText } from "./ai.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const assets = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
  "/emotion.js": ["emotion.js", "text/javascript"]
};

async function readBody(request, limit = 32000) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) throw new Error("Request is too large.");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Request must contain valid JSON.");
  }
}

export function createApp({ vts, pog, ai = new Ollama() }) {
  let busy = false;
  let aiBusy = false;
  let lastReactionAt = -Infinity;
  let cleanup = null;
  let cleanupTimer = null;
  let cleanupError = null;

  function cancelCleanup() {
    clearTimeout(cleanupTimer);
    cleanup = null;
    cleanupError = null;
  }

  async function pollPlayback(watching) {
    if (cleanup !== watching) return;
    if (busy) {
      cleanupTimer = setTimeout(() => pollPlayback(watching), 250);
      return;
    }
    let clearing = false;
    try {
      const status = await pog.playbackStatus();
      if (cleanup !== watching) return;
      const now = Date.now();
      if (now - watching.startedAt >= 10 * 60 * 1000) {
        throw new Error("Playback did not finish within 10 minutes.");
      }
      if (status !== "idle" && status !== "stopping") {
        watching.sawActivity = true;
        watching.idleSince = null;
      } else if (watching.sawActivity || status === "stopping") {
        watching.sawActivity = true;
        watching.idleSince ??= now;
        if (now - watching.idleSince >= 1500 && !busy) {
          // Share the action lock so a delayed clear cannot erase a new submission.
          busy = true;
          clearing = true;
          const state = await vts.expressions();
          if (cleanup === watching && state.modelID === watching.modelID) await vts.apply("", state);
          cleanup = null;
          return;
        }
      }
      cleanupTimer = setTimeout(() => pollPlayback(watching), 250);
    } catch (error) {
      if (cleanup !== watching) return;
      cleanup = null;
      cleanupError = `Expression auto-clear failed: ${error.message} Use Clear my expression to reset manually.`;
      console.error(cleanupError);
    } finally {
      if (clearing) busy = false;
    }
  }

  function watchPlayback(modelID) {
    const watching = { modelID, startedAt: Date.now(), sawActivity: false, idleSince: null };
    cleanup = watching;
    queueMicrotask(() => void pollPlayback(watching));
  }

  const server = http.createServer(async (request, response) => {
    const json = (status, data) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(data));
    };
    const host = request.headers.host;
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host ?? "")) return json(403, { error: "Local access only." });
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) return json(403, { error: "Cross-origin access is not allowed." });
    const url = new URL(request.url, `http://${host}`);
    if (request.method === "GET" && assets[url.pathname]) {
      const [filename, type] = assets[url.pathname];
      try {
        const content = await readFile(path.join(root, url.pathname === "/emotion.js" ? "" : "public", filename));
        response.writeHead(200, {
          "Content-Type": `${type}; charset=utf-8`,
          "Content-Security-Policy": "default-src 'self'; media-src 'self' blob:; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff"
        });
        response.end(content);
      } catch (error) {
        console.error(error);
        json(500, { error: "Could not load the panel." });
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/status") {
      try {
        await pog.status();
        json(200, { pog: true, vts: vts.authenticated, vtsPort: vts.port, busy, speechPending: cleanup !== null, error: cleanupError });
      } catch (error) {
        json(200, { pog: false, vts: vts.authenticated, vtsPort: vts.port, busy, speechPending: cleanup !== null, error: [error.message, cleanupError].filter(Boolean).join(" ") });
      }
      return;
    }
    const aiEndpoint = ["/api/ai/status", "/api/ai/rewrite", "/api/ai/react"].includes(url.pathname);
    if (request.method !== "POST" || (!aiEndpoint && !["/api/connect", "/api/speak", "/api/reset", "/api/skip"].includes(url.pathname))) {
      return json(404, { error: "Not found." });
    }
    if (!request.headers["content-type"]?.startsWith("application/json")) return json(415, { error: "JSON required." });
    if (aiEndpoint) {
      if (aiBusy) return json(409, { error: "Local AI is already processing a request." });
      aiBusy = true;
      const controller = new AbortController();
      const onClose = () => { if (!response.writableEnded) controller.abort(); };
      response.on("close", onClose);
      try {
        const body = await readBody(request, url.pathname === "/api/ai/react" ? 5 * 1024 * 1024 : 32000);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object.");
        if (url.pathname === "/api/ai/status") {
          json(200, await ai.status(controller.signal));
        } else if (url.pathname === "/api/ai/rewrite") {
          json(200, await ai.rewrite(validateText(body.text), controller.signal));
        } else {
          const input = validateReaction(body);
          const cooldownMs = Math.max(0, 30000 - (Date.now() - lastReactionAt));
          if (cooldownMs > 0) {
            json(200, { skipped: true, cooldownMs, message: "Waiting for the 30-second reaction cooldown." });
          } else if (busy || cleanup || !["idle", "stopping"].includes(await pog.playbackStatus())) {
            json(200, { skipped: true, message: "Waiting for current speech to finish." });
          } else {
            lastReactionAt = Date.now();
            json(200, await ai.react(input, controller.signal));
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(error.message);
          json(400, { error: error.message });
        }
      } finally {
        response.off("close", onClose);
        aiBusy = false;
      }
      return;
    }
    if (busy) return json(409, { error: "An action is already running. Please wait." });
    busy = true;
    let changed = false;
    try {
      const body = await readBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object.");
      if (["/api/speak", "/api/reset"].includes(url.pathname) && body.port !== undefined && body.port !== vts.port) {
        throw new Error("The VTube Studio port changed. Reconnect before sending or clearing expressions.");
      }
      if (url.pathname === "/api/connect") {
        if (body.port !== undefined && vts.setPort(body.port)) cancelCleanup();
        const state = await vts.expressions();
        json(200, { ...state, port: vts.port, suggestions: suggestMappings(state.expressions), emotions: Object.keys(emotions) });
      } else if (url.pathname === "/api/skip") {
        await pog.get("/skip");
        json(200, { message: "Skip requested." });
      } else if (url.pathname === "/api/reset") {
        const state = await vts.expressions();
        await vts.apply("", state);
        cancelCleanup();
        json(200, { message: "Cleared the expression activated by this program." });
      } else {
        const text = validateText(body.text);
        if (body.emotion !== undefined && (typeof body.emotion !== "string" || !Object.hasOwn(emotions, body.emotion))) throw new Error("Invalid speech emotion.");
        const emotion = body.emotion ?? detectEmotion(text);
        if (!body.mappings || typeof body.mappings !== "object" || Array.isArray(body.mappings)) {
          throw new Error("Emotion mappings are required.");
        }
        const expressionFile = body.mappings[emotion];
        if (typeof expressionFile !== "string") throw new Error("Invalid emotion mapping.");
        const state = await vts.expressions();
        if (body.modelID !== state.modelID) throw new Error("The loaded model changed. Refresh before sending.");
        if (body.reaction === true && (cleanup || !["idle", "stopping"].includes(await pog.playbackStatus()))) {
          return json(200, { skipped: true, message: "Reaction skipped because other speech started." });
        }
        await pog.status();
        await vts.apply(expressionFile, state);
        cancelCleanup();
        changed = true;
        await pog.speak(text);
        if (vts.owned) watchPlayback(state.modelID);
        json(200, {
          emotion, expressionFile,
          message: `Submitted to VTS-POG. Emotion: ${emotion}. ${expressionFile ? `Expression: ${expressionFile}. It will clear 1.5 seconds after the speech queue finishes.` : "No expression mapped; cleared this program's previous expression."}`
        });
      }
    } catch (error) {
      console.error(error.message);
      json(400, { error: `${error.message}${changed ? " Expression was updated, but speech submission failed; check VTS-POG before retrying to avoid duplicate audio." : ""}` });
    } finally {
      busy = false;
    }
  });
  server.on("close", cancelCleanup);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = path.join(process.env.LOCALAPPDATA ?? root, "ChatsuneBrain");
  const vts = new VTubeStudio({ store: tokenStore(directory) });
  const server = createApp({ vts, pog: new Pog() });
  server.on("error", error => {
    console.error(`Cannot start Chatsune Brain: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(3939, "127.0.0.1", () => console.log("Chatsune Brain: http://127.0.0.1:3939\nClick Connect in the panel, then Allow in VTube Studio."));
  const shutdown = () => {
    vts.close();
    server.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
