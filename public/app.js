import { detectEmotion } from "/emotion.js";

const element = id => document.getElementById(id);
let modelID = null;
let connectedPort = null;
let mappings = {};
let busy = false;
let aiBusy = false;
let aiController = null;
let captureStream = null;
let captureVersion = 0;
let watching = false;
let reactionTimer = null;
let previousImage = null;
let recentReactions = [];

function aiMessage(message, error = false) {
  element("aiStatus").textContent = message;
  element("aiStatus").classList.toggle("error", error);
}

function stopReactions() {
  watching = false;
  clearTimeout(reactionTimer);
  captureVersion++;
  aiController?.abort();
}

function stopSharing() {
  stopReactions();
  const stream = captureStream;
  captureStream = null;
  for (const track of stream?.getTracks() ?? []) track.stop();
  element("gamePreview").srcObject = null;
  element("gamePreview").hidden = true;
  previousImage = null;
  recentReactions = [];
  aiMessage("Window sharing and AI reactions stopped.");
  controls();
}

function show(message, error = false) {
  element("result").textContent = message;
  element("result").classList.toggle("error", error);
}

function controls() {
  for (const id of ["connect", "skip", "port"]) element(id).disabled = busy;
  for (const id of ["send", "reset"]) element(id).disabled = busy || !modelID;
  for (const id of ["rewrite", "checkAi", "chooseWindow"]) element(id).disabled = busy || aiBusy;
  for (const id of ["reactOnce", "startReactions"]) element(id).disabled = busy || aiBusy || !modelID || !captureStream || watching;
  element("stopSharing").disabled = !captureStream;
}

async function api(endpoint, body, signal) {
  const response = await fetch(`/api/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status}).`);
  return data;
}

async function status() {
  try {
    const response = await fetch("/api/status");
    if (!response.ok) throw new Error(`Status request failed (${response.status}).`);
    const data = await response.json();
    element("connections").textContent = `VTS-POG: ${data.pog ? "ready" : "unavailable"} | VTube Studio (port ${data.vtsPort}): ${data.vts ? "connected" : "not connected"}${data.error ? ` | ${data.error}` : ""}`;
  } catch (error) {
    element("connections").textContent = `Cannot reach Chatsune Brain: ${error.message}`;
  }
}

async function action(callback, signal) {
  if (busy) return false;
  busy = true;
  controls();
  try {
    await callback();
    return true;
  } catch (error) {
    if (!signal?.aborted) show(error.message, true);
    return false;
  } finally {
    busy = false;
    controls();
    await status();
  }
}

element("connect").addEventListener("click", () => action(async () => {
  const port = element("port").valueAsNumber;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("VTube Studio port must be a whole number between 1 and 65535.");
  }
  stopReactions();
  if (captureStream) aiMessage("Reactions paused while reconnecting. Start them again when ready.");
  show("Connecting... Check VTube Studio for the permission popup.");
  modelID = null;
  connectedPort = null;
  const data = await api("connect", { port });
  modelID = data.modelID;
  connectedPort = data.port;
  mappings = { ...data.suggestions };
  try {
    localStorage.setItem("chatsune:vtsPort", String(connectedPort));
    const saved = JSON.parse(localStorage.getItem(`chatsune:${modelID}`) ?? "{}");
    for (const emotion of data.emotions) {
      if (saved[emotion] === "" || data.expressions.some(expression => expression.file === saved[emotion])) {
        mappings[emotion] = saved[emotion];
      }
    }
  } catch (error) {
    show(`Connected, but saved settings could not be accessed: ${error.message}`, true);
  }
  element("model").textContent = `Model: ${data.modelName} (${data.expressions.length} expressions)`;
  element("mappings").replaceChildren();
  for (const emotion of data.emotions) {
    const label = document.createElement("label");
    label.textContent = emotion;
    const select = document.createElement("select");
    select.add(new Option("None / clear my previous expression", ""));
    for (const expression of data.expressions) select.add(new Option(expression.name, expression.file));
    select.value = mappings[emotion];
    select.addEventListener("change", () => {
      mappings[emotion] = select.value;
      try {
        localStorage.setItem(`chatsune:${modelID}`, JSON.stringify(mappings));
      } catch (error) {
        show(`Mapping changed for this session, but could not be saved: ${error.message}`, true);
      }
    });
    label.append(select);
    element("mappings").append(label);
  }
  if (!element("result").classList.contains("error")) show("Connected. Check the suggested mappings, then send some text.");
}));

element("port").addEventListener("input", () => {
  stopReactions();
  if (captureStream) aiMessage("Reactions paused because the VTube Studio port changed.");
  modelID = null;
  connectedPort = null;
  element("model").textContent = "Port changed. Connect to discover the model on this port.";
  element("mappings").replaceChildren();
  controls();
  show("Click Connect / refresh model to use this port.");
});

element("text").addEventListener("input", () => {
  element("preview").textContent = `Detected emotion: ${detectEmotion(element("text").value)}`;
});
element("speech").addEventListener("submit", event => {
  event.preventDefault();
  action(async () => {
    show("Changing expression and submitting speech...");
    const data = await api("speak", { text: element("text").value, modelID, mappings, port: connectedPort });
    show(data.message);
  });
});
element("skip").addEventListener("click", () => action(async () => show((await api("skip", {})).message)));
element("reset").addEventListener("click", () => action(async () => show((await api("reset", { port: connectedPort })).message)));

async function aiAction(callback) {
  if (aiBusy) return;
  aiBusy = true;
  const controller = new AbortController();
  aiController = controller;
  controls();
  try {
    await callback(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) {
      watching = false;
      clearTimeout(reactionTimer);
      aiMessage(`AI paused: ${error.message}`, true);
    }
  } finally {
    aiController = null;
    aiBusy = false;
    controls();
  }
}

element("checkAi").addEventListener("click", () => aiAction(async signal => {
  aiMessage("Checking Ollama and its vision model...");
  const data = await api("ai/status", {}, signal);
  aiMessage(`Local AI ready: ${data.model}.`);
}));

element("rewrite").addEventListener("click", () => aiAction(async signal => {
  const original = element("text").value;
  if (!original.trim()) throw new Error("Enter some text to rewrite first.");
  aiMessage("Rewriting your text locally. Nothing will be spoken automatically.");
  const data = await api("ai/rewrite", { text: original }, signal);
  if (element("text").value !== original) {
    aiMessage("Your text changed during the rewrite, so it was not overwritten. Try rewriting again.");
    return;
  }
  element("text").value = data.text;
  element("text").dispatchEvent(new Event("input"));
  aiMessage("AI rewrite is in the text box. Review it, then click Say it if you want to speak it.");
}));

element("chooseWindow").addEventListener("click", () => action(async () => {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error("Window capture is unavailable in this browser. Open this panel in desktop Chrome or Edge.");
  }
  stopSharing();
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: "window", frameRate: 1 }, audio: false,
    selfBrowserSurface: "exclude", systemAudio: "exclude"
  });
  const track = stream.getVideoTracks()[0];
  if (!track || track.getSettings().displaySurface !== "window") {
    for (const item of stream.getTracks()) item.stop();
    throw new Error("Select your game from the Window tab, not a screen or browser tab.");
  }
  captureStream = stream;
  track.addEventListener("ended", stopSharing, { once: true });
  const preview = element("gamePreview");
  preview.srcObject = stream;
  try {
    await preview.play();
  } catch (error) {
    stopSharing();
    throw new Error(`Could not preview the selected window: ${error.message}`);
  }
  if (captureStream !== stream || track.readyState !== "live") {
    stopSharing();
    throw new Error("Window sharing ended before it was ready. Select the game window again.");
  }
  preview.hidden = false;
  aiMessage(`Selected: ${track.label || "game window"}. No screenshots sent yet. Click React once or Start occasional reactions.`);
}));

function screenshot() {
  const video = element("gamePreview");
  if (!captureStream || !video.videoWidth || !video.videoHeight ||
      captureStream.getVideoTracks()[0]?.readyState !== "live") {
    throw new Error("The selected game window is not producing video. Select it again.");
  }
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 960 / video.videoWidth, 540 / video.videoHeight);
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create a window screenshot.");
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.65);
}

function scheduleReaction() {
  clearTimeout(reactionTimer);
  if (watching) reactionTimer = setTimeout(runReaction, 30000);
}

async function runReaction() {
  if (busy || aiBusy) {
    aiMessage("Waiting for the current action before checking the game.");
    scheduleReaction();
    return;
  }
  if (!modelID || !captureStream) {
    stopReactions();
    aiMessage("Connect your model and select a game window first.");
    controls();
    return;
  }
  const version = captureVersion;
  const connection = { modelID, port: connectedPort, mappings: { ...mappings } };
  await aiAction(async signal => {
    const image = screenshot();
    if (image === previousImage) {
      aiMessage("Game image unchanged; staying quiet.");
      return;
    }
    aiMessage("Watching the game with local AI...");
    const data = await api("ai/react", { image, previousImage, recent: recentReactions }, signal);
    if (signal.aborted || version !== captureVersion) return;
    if (data.skipped) {
      aiMessage(data.message);
      return;
    }
    previousImage = image;
    if (!data.react) {
      aiMessage("Nothing clearly interesting to react to; staying quiet.");
      return;
    }
    if (busy || modelID !== connection.modelID || connectedPort !== connection.port) {
      aiMessage("Discarded this reaction because another action or model change took place.");
      return;
    }
    const submittedSuccessfully = await action(async () => {
      if (version !== captureVersion || signal.aborted) return;
      const submitted = await api("speak", { ...connection, text: data.text, emotion: data.emotion, reaction: true }, signal);
      if (version !== captureVersion || signal.aborted) return;
      if (!submitted.skipped) recentReactions = [...recentReactions, data.text].slice(-5);
      aiMessage(submitted.skipped ? submitted.message : `Reaction (${data.emotion}): ${data.text}`);
      show(submitted.message);
    }, signal);
    if (!submittedSuccessfully && !signal.aborted) {
      watching = false;
      aiMessage("Reaction speech failed. Automatic reactions paused; check the speech error above.", true);
    }
  });
  if (version === captureVersion) scheduleReaction();
}

element("reactOnce").addEventListener("click", runReaction);
element("startReactions").addEventListener("click", () => {
  watching = true;
  controls();
  runReaction();
});
element("stopSharing").addEventListener("click", stopSharing);
window.addEventListener("pagehide", stopSharing);
try {
  const savedPort = localStorage.getItem("chatsune:vtsPort");
  if (savedPort !== null) {
    const port = Number(savedPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Saved VTube Studio port is invalid. Select a valid port.");
    element("port").value = String(port);
  }
} catch (error) {
  show(`Could not restore the VTube Studio port: ${error.message}`, true);
}
status();
setInterval(status, 10000);
