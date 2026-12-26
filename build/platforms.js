// The Mac app runs on both kinds of Mac, so it needs the speech library for both. npm installs only the one for this computer.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

if (process.platform === 'darwin') {
  const { version } = JSON.parse(readFileSync(new URL('../node_modules/sherpa-onnx-node/package.json', import.meta.url)));
  execSync(`npm install --no-save --force ${['arm64', 'x64'].map((a) => `sherpa-onnx-darwin-${a}@${version}`).join(' ')}`, { stdio: 'inherit' });
}
