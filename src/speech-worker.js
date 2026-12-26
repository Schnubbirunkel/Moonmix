// Runs as a process of its own, started by speech.js.
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import sherpa from 'sherpa-onnx-node';
import { pieces } from './speech.js';

const RATE = 16000, file = (name) => join(process.argv[2], name);
let recognizer;
process.on('message', ({ id, samples }) => {
  try {
    recognizer ??= new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: { transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), joiner: file('joiner.int8.onnx') }, tokens: file('tokens.txt'), modelType: 'nemo_transducer', numThreads: Math.max(1, Math.min(4, availableParallelism() - 1)), provider: 'cpu' },
    });
    const text = pieces(samples, RATE).filter((p) => p.length > RATE / 5).map((p) => {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: RATE, samples: p });
      recognizer.decode(stream);
      return recognizer.getResult(stream).text.trim();
    }).filter(Boolean).join(' ');
    process.send({ id, text });
  } catch (e) { process.send({ id, error: e.message }); }
});
process.on('disconnect', () => process.exit());
