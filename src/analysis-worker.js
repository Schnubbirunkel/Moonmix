import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync, writeFileSync } from 'node:fs';
import { analyze } from './analysis.js';
import { parseWav, writeWav } from './wav.js';

const { file, options } = workerData;
const wav = parseWav(readFileSync(file));
const result = analyze(wav, options);
if (options.convertTo) writeFileSync(options.convertTo, writeWav(wav.channels, wav.sampleRate, options.bits));
parentPort.postMessage(result);
