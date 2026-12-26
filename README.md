# Moonmix

*[English](README.en.md)*

Du machst die Musik, die KI mischt und mastert. Moonmix verbindet Claude, Gemini oder ein Modell auf deinem eigenen Server mit deiner offenen Session in **Luna** oder **Reaper**.

![Moonmix nach einer Mix-Runde](docs/moonmix.png)

## Was die KI kann

- Fader, Panorama, Mute, Solo, Sends, Busse und Routing setzen
- jedes installierte Plugin laden und einstellen, die eingebauten genauso wie VSTs
- Automation für Fader, Panorama und Plugin-Regler schreiben
- Spuren und Master rendern und messen: LUFS, True Peak, Dynamik, neun Frequenzbänder, Stereobreite
- deinen Song mit einem Referenzsong vergleichen (MP3, WAV, FLAC, M4A)
- den Master als WAV nach `Musik/Moonmix` exportieren, wenn du darum bittest

Für Clips, Noten, Aufnahmen und das Löschen von Spuren gibt es keine Befehle.

## Zurück und vor

Moonmix merkt sich jeden Schritt der KI. **Roh**, **Mix** und **Master** schalten direkt zwischen den drei Fassungen um, „Zurück“ und „Vor“ gehen schrittweise, „Anfang“ setzt alles auf den Stand vor der KI. Unter „Alle Schritte“ springst du an jede Stelle. Eigene Änderungen in der DAW tauchen als eigener Schritt auf. Machst du von einem früheren Stand aus weiter, fallen die späteren Schritte weg, wie beim Undo in der DAW.

Hast du nach der KI selbst noch etwas geändert, hältst du das mit **Stand speichern** unter einem eigenen Namen fest. Von dort springst du auf „Roh“ und mit einem Klick wieder zurück. Gespeicherte Stände gehören zum Undo-Verlauf der DAW: Änderst du von einem früheren Stand aus etwas, gehen sie verloren. Bevor die KI das tut, fragt Moonmix nach.

## Presets

**Als Preset speichern** hebt einen fertigen Mix, ein Master oder beides für andere Songs auf: Pegel, Panorama, Busse, Sends und Plugins samt Einstellungen. Automation und Instrumente bleiben draußen, einzelne Plugins kannst du abwählen. **Preset anwenden** ordnet die Spuren nach Namen zu, und du kannst jede Zuordnung ändern. Ist ein Plugin schon auf der Spur, bekommt es die gespeicherten Einstellungen, sonst kommt es dazu. Mit „Zurück“ nimmst du alles wieder heraus.

Reaper sichert Plugins vollständig. Luna gibt nur die Stellung der Regler heraus: Geladene Samples oder Impulsantworten sind dort nicht im Preset. Ein Preset gilt für die DAW, in der es entstanden ist.

## Herunterladen

Auf der [Release-Seite](https://github.com/Schnubbirunkel/Moonmix/releases/latest) gibt es beide Apps. Moonmix muss auf demselben Computer laufen wie deine DAW und braucht Luna ab 3.1.4 oder Reaper ab 6.37.

**Mac** (Apple Silicon und Intel): `Moonmix-…-Mac.dmg` öffnen und Moonmix in den Programme-Ordner ziehen. Die App ist nicht bei Apple registriert, deshalb blockiert macOS den ersten Start. Geh dann zu Systemeinstellungen > Datenschutz & Sicherheit und klick unten auf „Dennoch öffnen“.

**Windows:** `Moonmix-…-Windows.exe` starten. Warnt Windows vor einer unbekannten App, klick auf „Weitere Informationen“ und „Trotzdem ausführen“.

**Reaper** braucht einmalig die Brücke: Einstellungen > „Reaper-Brücke installieren“, dann Reaper neu starten. Luna braucht nichts weiter.

## Updates

Moonmix sucht beim Start und danach alle sechs Stunden auf GitHub nach einer neuen Version. Gibt es eine, erscheint oben der Knopf „Update“. Ein Klick lädt sie, tauscht die App aus und startet sie neu. Von Hand suchst du in den Einstellungen unter „Updates“. Die Versionen bis 0.2.0 können das noch nicht, dort lädst du die neue App einmal selbst herunter.

## Diktieren

Mit „Diktieren“ sprichst du deine Wünsche ein, statt sie zu tippen. Beim ersten Mal lädt Moonmix dafür eine Spracherkennung (479 MB). Sie versteht Deutsch, Englisch und 23 weitere Sprachen und arbeitet nur auf deinem Computer. Der Text landet im Eingabefeld, du kannst ihn vor dem Senden noch ändern. Das Mikrofon wählst du in den Einstellungen.

## KI verbinden

| KI | Was du brauchst | API-Schlüssel |
|---|---|---|
| Claude | [Claude Code](https://claude.com/claude-code), einmal angemeldet | nein, läuft über dein Abo |
| Gemini | Googles [Antigravity CLI](https://antigravity.google), einmal angemeldet, dann in den Einstellungen eintragen | nein, läuft über dein Google-Konto |
| Eigener Server | Adresse und Modell in den Einstellungen | nur wenn dein Server einen verlangt |

Fehlt eins der Programme, zeigen die Einstellungen den Befehl zum Installieren. Dort gibt es auch den Knopf „Anmelden“.

„Eigener Server“ ist alles mit OpenAI-Schnittstelle, zum Beispiel Ollama, LM Studio, vLLM oder OpenRouter. Das Modell muss Tool Calling beherrschen und sollte mindestens 32.000 Tokens Kontext haben. Bei Ollama musst du die Kontextlänge am Server selbst hochsetzen.

## Gut zu wissen

- **Arbeite am Anfang mit einer Kopie deiner Session.** Moonmix ist neu, und das Luna-SDK ist noch Beta.
- Die Schritte liegen im Undo-Verlauf der DAW. Reaper vergisst ihn beim Schließen des Projekts, dann beginnt auch Moonmix neu. Speichere wichtige Zwischenstände deshalb als eigene Session.
- Jeder Song hat sein eigenes Gespräch. Es bleibt nach dem Schließen erhalten, bis du „Neues Gespräch“ klickst, und liegt unverschlüsselt in deinem Benutzerordner.
- Setz in der DAW Marker (in Reaper auch Regionen) wie „Strophe“ oder „Refrain“. Dann kennt die KI die Zeiten und du sagst nur noch „Refrain lauter“.
- Moonmix schickt der KI Messwerte, Spurnamen, Plugin-Namen und Reglerwerte. Dein Audio bleibt auf dem Computer.
- Die KI hört nicht. Sie urteilt nach Messwerten, die letzte Entscheidung treffen deine Ohren.
- Einstellungen und ein eventueller API-Schlüssel liegen unverschlüsselt in deinem Benutzerordner.
- Reaper kann keine Preset-Namen auflisten und misst nur nach dem Fader.

## Entwicklung

Mit [Node.js](https://nodejs.org) ab Version 22: `npm install`, dann `npm run app` für die App, `npm test` für die Tests und `npm run dist` für die Installationsdateien. `npm run app -- --demo` startet einen Demo-Song ohne DAW. `npm start` öffnet Moonmix ohne App im Browser, auch unter Linux.

MIT-Lizenz. `vendor/luna-sdk` ist Universal Audios LUNA Builder SDK (Apache 2.0). Moonmix ist kein Produkt von Universal Audio oder Cockos. Die Spracherkennung ist NVIDIAs Parakeet TDT 0.6B v3 (CC BY 4.0) mit sherpa-onnx (Apache 2.0).
