# Chatsune Brain

A personal local browser panel for VTS-POG speech and VTube Studio expressions. Requires Node.js 22+.

## Start

1. Run VTS-POG on its default port **3800**, and select your usual TTS voice.
2. Run VTube Studio, load your model, and enable **Allow Plugin API access**. Note the API port of the instance with your model (default **8001**).
3. Double-click **Start Chatsune Brain.cmd** (installs the one dependency on first launch), or run `npm install` then `npm start`.
4. Open **http://127.0.0.1:3939**. Set **VTube Studio API port** to that instance's port, click **Connect / refresh model**, then **Allow** the Chatsune Brain plugin in VTube Studio. The last successfully connected port is remembered in this browser.
5. Review the suggested emotion mappings. Pick the appropriate expression for each emotion, then enter text and click **Say it + change expression**.

The panel discovers `.exp3.json` expressions on the current model. Mappings are saved in browser local storage per model. Refresh after switching models; sending with a stale model is rejected. If expression names aren't recognizable, select mappings manually.

## Optional local AI

1. Install [Ollama for Windows](https://ollama.com/download/windows) and leave it running on its default local port **11434**.
2. In a terminal, run `ollama pull gemma3:4b`. The vision model download is approximately **3.4 GB**. No API key is needed. Use an up-to-date Ollama version.
3. Restart Chatsune Brain and refresh the panel. Click **Check local AI** to verify the model.
4. **AI rewrite (preview only)** rewrites the text box in a playful, friendly, sassy voice. Review the result before clicking **Say it**; rewrites never speak automatically.
5. To watch a game, use the panel in desktop **Chrome or Edge**. Click **Select game window** and choose the game from the browser picker's **Window** tab. Entire-screen and browser-tab sharing are rejected. Selection only previews the window; no screenshots are sent until you click **React once** or **Start occasional reactions**.
6. Automatic mode checks no more than once every **30 seconds**, and stays quiet for unchanged scenes, ordinary gameplay, or anything the model does not find clearly interesting. It can compare the previous observation and avoids repeating its five recent reactions. Generated reactions are one short sentence and select an AI emotion using your existing mappings.
7. **Stop sharing / reactions**, closing the game window, or the browser's stop-sharing control cancels pending AI work, releases capture, and prevents late reactions from being submitted. Audio already submitted cannot be recalled; use **Skip current audio**. Changing VTube Studio ports or reconnecting pauses reactions; start them again afterwards.

Frames are JPEGs scaled to at most **960 x 540**. Only the selected window is captured, without audio. Screenshots and recent reactions stay in memory, are sent only to **local Ollama**, and are not saved to disk by this program. VTS-POG receives only the resulting speech text, which its selected TTS provider may send to the cloud. Avoid sharing windows containing private information; game overlays can still appear in a window capture.

Reactions wait for existing speech to finish, using the same VTS-POG **2.0.56+** playback-status API required for auto-clear. Errors pause automatic reactions and appear in the AI status. Keep the panel open (preferably visible on another monitor); browsers may throttle background tabs, and minimized/protected games may produce frozen or blank captures. This is periodic screenshot commentary, not continuous video understanding: quick events may be missed and AI can misinterpret images. Previewed rewrites may also change meaning, so review them.

Ollama shares GPU memory and compute with your game and VTube Studio. If gameplay slows down, stop reactions. The model remains loaded for up to two minutes after an AI request. Manual speech and expression controls still work without Ollama. To customize the character voice, edit `ai.js`.

## Behavior

- Typed speech uses English keyword rules to select happy, sad, angry, surprised, embarrassed, or neutral. AI game reactions select their own emotion. Mixed keyword emotions use the most matches; ties favor embarrassed, angry, sad, surprised, then happy. Simple negations are ignored, but sarcasm and complex language are not understood. Edit `emotion.js` to customize the rules.
- Speech goes to VTS-POG's documented `/pog` endpoint using its currently selected provider and voice. Text is URL-encoded, including Unicode and punctuation. This queues speech; a successful request does **not** guarantee audible playback. VTS-POG's own queue, character limits, provider configuration, and audio settings still apply.
- Expressions change **at submission time**, not at the start of queued playback, and automatically clear **1.5 seconds after speech finishes**. The program polls VTS-POG's `/ttsStatus` every 250 ms, waits for processing/playback to be observed, then waits for 1.5 seconds of idle/stopping status. New playback restarts that delay. Because the API reports the shared queue rather than individual messages, clearing waits for the queue to finish if more messages are queued. Requires VTS-POG **2.0.56+**.
- A new submission replaces the previous pending auto-clear; **Clear my expression** cancels it. Auto-clear never clears an expression on a different model. Playback-status errors or a 10-minute monitoring timeout appear in the panel's connection status and server console; use **Clear my expression** manually in that case. Keep the server running for auto-clear to work.
- Only the previous expression activated by this program is cleared. It doesn't clear unrelated expressions/accessories or claim ownership of an already-active expression. If the server is restarted, it loses ownership tracking; use VTube Studio to clear any expression left active.
- Expression failures prevent speech submission. Speech failures after expression changes are reported explicitly; network timeouts can leave speech delivery uncertain, so check the queue before retrying.
- **Skip current audio** calls VTS-POG's `/skip`; it does not clear the remaining queue. Expressions still auto-clear after playback stops and the queue finishes.
- Reconnect after restarting VTube Studio. If the token is revoked, Connect requests permission again.
- To use another VTube Studio instance, change **VTube Studio API port** and click **Connect / refresh model**. Ports must be whole numbers from **1 to 65535**; connections always stay on this PC. Changing the field disables speech/expression controls until you reconnect. Switching connections cancels pending auto-clear and forgets expression ownership for the previous instance, even if both instances use the same model. **Clear my expression before switching** if you want to remove the previous instance's expression.

The web server binds only to `127.0.0.1:3939`. No remote access or cloud emotion processing is provided. VTS-POG may use a cloud TTS provider according to its own settings. VTube Studio tokens are saved outside the workspace in `%LOCALAPPDATA%\ChatsuneBrain`: `vts-token.json` for port 8001 and `vts-token-PORT.json` for other ports. Don't share those files. Closing the command window stops the server.

## Development

`npm test` runs local mock integration tests without speaking through or changing your real model, downloading an AI model, or sharing your screen.

API references: [VTS-POG local API](https://vtspog.com/docs/article/local-api/), [VTube Studio public API](https://github.com/DenchiSoft/VTubeStudio), and [Ollama chat API](https://docs.ollama.com/api/chat).
