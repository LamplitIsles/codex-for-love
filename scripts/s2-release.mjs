import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const S2_BINARY_SHA256 = '55d2cdf8b97cef44e7625cfb6ac4e44622a966248a1b8c27694ea54733713f96';
const ZIP_SHA256 = '1a3d5ea33ccff6053b8c1457e2185a11591e404158e1e0ef71c7bb759ffa9b1e';
const URL = 'https://github.com/s2-streamstore/s2/releases/download/s2-cli-v0.52.0/s2-x86_64-unknown-linux-musl.zip';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** The injected binary is subject to exactly the same checksum as a download. */
export async function prepareS2Binary(destination, partnerManifest, injected = process.env.CFL_S2_BUILD_BINARY) {
  let binary;
  if (injected) binary = await readFile(injected);
  else {
    const tmp = await mkdtemp(join(tmpdir(), 'cfl-s2-release-'));
    try {
      const archive = join(tmp, 's2.zip');
      execFileSync('curl', ['--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https', '--max-time', '120', '--max-filesize', '134217728', '--output', archive, URL], { stdio: 'ignore' });
      const bytes = await readFile(archive);
      if (digest(bytes) !== ZIP_SHA256) throw new Error('S2 release archive checksum mismatch');
      const yauzl = createRequire(partnerManifest)('yauzl');
      binary = await new Promise((resolve, reject) => {
        yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
          if (error) return reject(error);
          let found = false;
          zip.on('error', reject);
          zip.on('end', () => { if (!found) reject(new Error('S2 release binary missing')); });
          zip.on('entry', entry => {
            if (entry.fileName !== 's2') { zip.readEntry(); return; }
            if (found || entry.uncompressedSize > 64 * 1024 * 1024) { zip.close(); reject(new Error('Invalid S2 release binary')); return; }
            found = true;
            zip.openReadStream(entry, (streamError, stream) => {
              if (streamError) { zip.close(); reject(streamError); return; }
              const chunks = []; stream.on('data', chunk => chunks.push(chunk));
              stream.on('error', reject); stream.on('end', () => { zip.close(); resolve(Buffer.concat(chunks)); });
            });
          });
          zip.readEntry();
        });
      });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }
  if (digest(binary) !== S2_BINARY_SHA256) throw new Error('S2 executable checksum mismatch');
  await writeFile(destination, binary, { mode: 0o755 }); await chmod(destination, 0o755);
}
