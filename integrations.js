import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const plugin = { pluginName: "Chatsune Brain", pluginDeveloper: "Chatsune Brain" };

export function tokenStore(directory) {
  const filename = port => path.join(directory, port === 8001 ? "vts-token.json" : `vts-token-${port}.json`);
  return {
    async load(port = 8001) {
      try {
        const value = JSON.parse(await readFile(filename(port), "utf8"));
        if (typeof value.token !== "string" || !value.token) throw new Error("Invalid stored VTube Studio token.");
        return value.token;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async save(token, port = 8001) {
      await mkdir(directory, { recursive: true });
      await writeFile(filename(port), JSON.stringify({ token }), { mode: 0o600 });
    }
  };
}

export class VTubeStudio {
  constructor({ url = "ws://127.0.0.1:8001", store, timeout = 10000, approvalTimeout = 120000 }) {
    this.url = url;
    this.store = store;
    this.timeout = timeout;
    this.approvalTimeout = approvalTimeout;
    this.pending = new Map();
    this.authenticated = false;
    this.owned = null;
  }

  get port() {
    const url = new URL(this.url);
    return Number(url.port || (url.protocol === "wss:" ? "443" : "80"));
  }

  setPort(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("VTube Studio port must be a whole number between 1 and 65535.");
    }
    if (port === this.port) return false;
    if (this.connecting) throw new Error("Wait for the current VTube Studio connection attempt to finish.");
    this.close();
    this.owned = null;
    this.url = `ws://127.0.0.1:${port}`;
    return true;
  }

  async connect() {
    if (this.socket?.readyState === WebSocket.OPEN && this.authenticated) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.openAndAuthenticate();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async openAndAuthenticate() {
    this.close();
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.on("message", raw => {
      if (this.socket !== socket) return;
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        socket.terminate();
        this.failPending(new Error("VTube Studio returned invalid JSON."));
        return;
      }
      const pending = this.pending.get(message.requestID);
      if (!pending) return;
      this.pending.delete(message.requestID);
      clearTimeout(pending.timer);
      if (message.messageType === "APIError") {
        pending.reject(new Error(`VTube Studio (${message.data?.errorID}): ${message.data?.message}`));
      } else if (message.messageType !== pending.expected) {
        pending.reject(new Error(`Unexpected VTube Studio response: ${message.messageType}`));
      } else {
        pending.resolve(message.data);
      }
    });
    socket.on("error", error => {
      if (this.socket !== socket) return;
      this.authenticated = false;
      this.failPending(new Error(`VTube Studio connection failed: ${error.message}`));
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.authenticated = false;
      this.failPending(new Error("VTube Studio disconnected. Reconnect from the panel."));
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.terminate();
          reject(new Error("VTube Studio connection timed out. Enable Allow Plugin API access."));
        }, this.timeout);
        const done = callback => value => {
          clearTimeout(timer);
          socket.off("open", opened);
          socket.off("error", failed);
          socket.off("close", closed);
          callback(value);
        };
        const opened = done(resolve);
        const failed = done(reject);
        const closed = done(() => reject(new Error("VTube Studio closed before connecting.")));
        socket.once("open", opened);
        socket.once("error", failed);
        socket.once("close", closed);
      });
      let token = await this.store.load(this.port);
      if (token) {
        const result = await this.request("AuthenticationRequest", { ...plugin, authenticationToken: token });
        if (result.authenticated) {
          this.authenticated = true;
          return;
        }
      }
      const result = await this.request("AuthenticationTokenRequest", plugin, this.approvalTimeout);
      token = result.authenticationToken;
      if (typeof token !== "string" || !token) throw new Error("VTube Studio did not return an authentication token.");
      const auth = await this.request("AuthenticationRequest", { ...plugin, authenticationToken: token });
      if (!auth.authenticated) throw new Error(`VTube Studio authentication denied: ${auth.reason}`);
      await this.store.save(token, this.port);
      this.authenticated = true;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  request(messageType, data = {}, timeout = this.timeout) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("VTube Studio is not connected."));
    const requestID = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestID);
        reject(new Error(`${messageType} timed out. If approval is pending, click Allow in VTube Studio, then reconnect.`));
      }, timeout);
      this.pending.set(requestID, { resolve, reject, timer, expected: messageType.replace(/Request$/, "Response") });
      this.socket.send(JSON.stringify({
        apiName: "VTubeStudioPublicAPI", apiVersion: "1.0", requestID, messageType, data
      }), error => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(requestID);
        reject(error);
      });
    });
  }

  async expressions() {
    await this.connect();
    const state = await this.request("ExpressionStateRequest");
    if (!state.modelLoaded) throw new Error("Load a model in VTube Studio first.");
    return state;
  }

  async apply(expressionFile, state) {
    if (expressionFile && !state.expressions.some(expression => expression.file === expressionFile)) {
      throw new Error("That expression is not available on the current model. Refresh the model.");
    }
    // Only deactivate an expression this program activated, never unrelated accessories.
    if (this.owned?.modelID === state.modelID && this.owned.file !== expressionFile) {
      if (state.expressions.some(expression => expression.file === this.owned.file)) {
        await this.request("ExpressionActivationRequest", { expressionFile: this.owned.file, active: false });
      }
      this.owned = null;
    } else if (this.owned?.modelID !== state.modelID) {
      this.owned = null;
    }
    if (expressionFile) {
      const expression = state.expressions.find(item => item.file === expressionFile);
      if (!expression.active || this.owned?.file === expressionFile) {
        await this.request("ExpressionActivationRequest", { expressionFile, active: true, fadeTime: 0.25 });
        this.owned = { modelID: state.modelID, file: expressionFile };
      }
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  close() {
    this.authenticated = false;
    this.failPending(new Error("VTube Studio connection closed."));
    const socket = this.socket;
    this.socket = null;
    socket?.terminate();
  }
}

export class Pog {
  constructor(url = "http://127.0.0.1:3800") {
    this.url = url;
  }

  async get(endpoint, parameters = {}) {
    const url = new URL(endpoint, this.url);
    url.search = new URLSearchParams(parameters).toString();
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (endpoint === "/ttsStatus" && response.status === 404) {
        throw new Error("Playback-status API is unavailable. Update VTS-POG to 2.0.56 or newer to enable expression auto-clear.");
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      throw new Error(`VTS-POG request failed: ${error.message}. Check that VTS-POG is running on port 3800.`);
    }
  }

  async status() {
    if ((await this.get("/status")).trim() !== "1") throw new Error("VTS-POG did not report ready.");
    return true;
  }

  async playbackStatus() {
    const status = (await this.get("/ttsStatus")).trim();
    if (!["idle", "starting", "delaying", "waitingTTS", "playing", "stopping"].includes(status)) {
      throw new Error(`Invalid VTS-POG playback status: ${status}. Auto-clear requires VTS-POG 2.0.56 or newer.`);
    }
    return status;
  }

  async speak(text) {
    await this.get("/pog", { text, user: "Chatsune Brain" });
  }
}
