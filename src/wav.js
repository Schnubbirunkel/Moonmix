// WAV reading (16/24/32-bit PCM, 32/64-bit float) and 24-bit/float writing.
export function parseWav(buf) {
  if (buf.length < 12 || !['RIFF', 'RF64'].includes(buf.toString('latin1', 0, 4)) || buf.toString('latin1', 8, 12) !== 'WAVE') throw new Error('Not a WAV file');
  let pos = 12, fmt, dataStart, dataLen;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (id === 'fmt ') {
      fmt = { tag: buf.readUInt16LE(start), channels: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) };
      if (fmt.tag === 0xfffe) fmt.tag = buf.readUInt16LE(start + 24);
    } else if (id === 'data') {
      // Streaming writers leave 0 or 0xFFFFFFFF here: take what is in the file.
      if (size === 0xffffffff || start + size > buf.length) size = buf.length - start;
      dataStart = start; dataLen = size;
      break;
    }
    pos = start + size + (size & 1);
  }
  if (!fmt || dataStart === undefined) throw new Error('Incomplete WAV file');
  const bytes = fmt.bits / 8, frame = bytes * fmt.channels, n = Math.floor(dataLen / frame);
  const read = fmt.tag === 3 && bytes === 4 ? (o) => buf.readFloatLE(o)
    : fmt.tag === 3 && bytes === 8 ? (o) => buf.readDoubleLE(o)
    : fmt.tag === 1 && bytes === 2 ? (o) => buf.readInt16LE(o) / 32768
    : fmt.tag === 1 && bytes === 3 ? (o) => buf.readIntLE(o, 3) / 8388608
    : fmt.tag === 1 && bytes === 4 ? (o) => buf.readInt32LE(o) / 2147483648 : null;
  if (!read) throw new Error(`Unsupported WAV format (type ${fmt.tag}, ${fmt.bits} bit)`);
  const channels = Array.from({ length: Math.min(fmt.channels, 2) }, () => new Float32Array(n));
  for (let c = 0; c < channels.length; c++) {
    const out = channels[c];
    for (let i = 0, o = dataStart + c * bytes; i < n; i++, o += frame) out[i] = read(o);
  }
  return { sampleRate: fmt.rate, channels, frames: n };
}

export function writeWav(channels, sampleRate, bits = 32) {
  const n = channels[0].length, nc = channels.length, bytes = bits / 8, dataLen = n * nc * bytes;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(36 + dataLen, 4); buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(bits === 32 ? 3 : 1, 20); buf.writeUInt16LE(nc, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * nc * bytes, 28); buf.writeUInt16LE(nc * bytes, 32); buf.writeUInt16LE(bits, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(dataLen, 40);
  const full = bits === 24 ? 8388608 : 32768;
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++, o += bytes) {
    if (bits === 32) { buf.writeFloatLE(channels[c][i], o); continue; }
    // TPDF dither, one LSB each way.
    const v = Math.round(channels[c][i] * full + Math.random() - Math.random());
    buf.writeIntLE(Math.max(-full, Math.min(full - 1, v)), o, bytes);
  }
  return buf;
}
