# Moonmix

*[Deutsch](README.md)*

You make the music, the AI mixes and masters it. Moonmix connects Claude, Gemini or a model on your own server to your open session in **LUNA** or **REAPER**.

![Moonmix after a round of mixing](docs/moonmix-en.png)

## What the AI can do

- set faders, pans, mutes, solos, sends, buses and routing
- load and adjust any installed plug-in, built-in ones and VSTs alike
- write automation for faders, pans and plug-in controls
- render and measure tracks and the master: LUFS, true peak, dynamics, nine frequency bands, stereo width
- compare your song with a reference song (MP3, WAV, FLAC, M4A)
- export the master as WAV to `Music/Moonmix` when you ask for it

There are no commands for clips, notes, recordings or deleting tracks.

## Back and forth

Moonmix remembers every step of the AI. **Raw**, **Mix** and **Master** switch directly between the three versions, "Back" and "Forward" go step by step, and "Start" returns to the state before the AI. "All steps" lets you jump anywhere. Your own changes in the DAW appear as a step of their own. If you continue from an earlier state, the later steps are dropped, as with undo in the DAW.

If you have changed something yourself after the AI, **Save state** keeps it under a name of your own. From there you can jump to "Raw" and back again with one click. Saved states are part of the DAW's undo history: if you change something from an earlier state, they are lost. Moonmix asks before the AI does that.

## Presets

**Save as preset** keeps a finished mix, a master or both for other songs: levels, pans, buses, sends and plug-ins with their settings. Automation and instruments stay out, and you can leave out single plug-ins. **Use preset** matches the tracks by name, and you can change every match. A plug-in that is already on the track gets the saved settings; otherwise it is added. "Back" takes everything out again.

REAPER saves plug-ins completely. LUNA only hands out the positions of the controls, so loaded samples or impulse responses are not part of the preset there. A preset works in the DAW it was made in.

## Download

Both apps are on the [release page](https://github.com/Schnubbirunkel/Moonmix/releases/latest). Moonmix must run on the same computer as your DAW and needs LUNA 3.1.4 or newer, or REAPER 6.37 or newer.

**Mac** (Apple silicon and Intel): open `Moonmix-…-Mac.dmg` and drag Moonmix into the Applications folder. The app is not registered with Apple, so macOS blocks the first start. Go to System Settings > Privacy & Security and click "Open Anyway" at the bottom.

**Windows:** run `Moonmix-…-Windows.exe`. If Windows warns about an unknown app, click "More info" and "Run anyway".

**REAPER** needs the bridge once: Settings > "Install Reaper bridge", then restart REAPER. LUNA needs nothing else.

## Updates

Moonmix looks for a new version on GitHub when it starts and every six hours after that. If there is one, an "Update" button appears at the top. One click downloads it, replaces the app and restarts it. To check by hand, open "Updates" in the settings. Versions up to 0.2.0 cannot do this yet, so download the new app yourself once.

## Dictate

With "Dictate" you say what you want instead of typing it. The first time, Moonmix downloads speech recognition for it (479 MB). It understands English, German and 23 other languages and works only on your computer. The text goes into the input field, where you can still change it before sending. Choose the microphone in the settings.

## Connect an AI

| AI | What you need | API key |
|---|---|---|
| Claude | [Claude Code](https://claude.com/claude-code), signed in once | no, uses your plan |
| Gemini | Google's [Antigravity CLI](https://antigravity.google), signed in once, then added in the settings | no, uses your Google account |
| Own server | address and model in the settings | only if your server asks for one |

If one of these programs is missing, the settings show the command to install it. The "Sign in" button is there too.

"Own server" is anything with the OpenAI interface, such as Ollama, LM Studio, vLLM or OpenRouter. The model must support tool calling and should have at least 32,000 tokens of context. With Ollama, raise the context length on the server itself.

## Good to know

- **Work on a copy of your session at first.** Moonmix is new, and the LUNA SDK is still beta.
- The steps live in the DAW's undo history. REAPER forgets it when the project is closed, and Moonmix then starts afresh. Save important stages as sessions of their own.
- Every song has its own conversation. It is kept after closing, until you click "New conversation", and is stored unencrypted in your user folder.
- Set markers in the DAW (in REAPER regions too) such as "Verse" or "Chorus". The AI then knows the times, and you just say "chorus louder".
- Moonmix sends the AI measurements, track names, plug-in names and control values. Your audio stays on the computer.
- The AI cannot hear. It judges by measurements; your ears decide.
- Settings and an API key, if any, are stored unencrypted in your user folder.
- REAPER cannot list preset names and measures after the fader only.

## Development

With [Node.js](https://nodejs.org) 22 or newer: `npm install`, then `npm run app` for the app, `npm test` for the tests and `npm run dist` for the installers. `npm run app -- --demo` starts a demo song without a DAW. `npm start` opens Moonmix in the browser instead, on Linux too.

MIT license. `vendor/luna-sdk` is Universal Audio's LUNA Builder SDK (Apache 2.0). Moonmix is not a product of Universal Audio or Cockos. Speech recognition is NVIDIA's Parakeet TDT 0.6B v3 (CC BY 4.0) with sherpa-onnx (Apache 2.0).
