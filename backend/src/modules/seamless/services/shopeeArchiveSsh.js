const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

async function fetchOverSsh({ target, identity, knownHosts, token }, job, method, maxBytes) {
  const directory = await mkdtemp(path.join(tmpdir(), 'seamless-shopee-archive-'));
  try {
    const keyFile = path.join(directory, 'key');
    const hostsFile = path.join(directory, 'known_hosts');
    await Promise.all([
      writeFile(keyFile, identity, { mode: 0o600 }),
      writeFile(hostsFile, knownHosts, { mode: 0o600 }),
    ]);
    const reply = await new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(method === 'HEAD' ? 8000 : 25000);
      const child = spawn('ssh', [
        '-F', 'none', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
        '-o', 'IdentityAgent=none', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${hostsFile}`, '-i', keyFile, '--', target, 'document',
      ], { signal, stdio: ['pipe', 'pipe', 'ignore'] });
      const chunks = [];
      let bytes = 0;
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > (method === 'HEAD' ? 4 : maxBytes + 4)) {
          child.kill();
          return;
        }
        chunks.push(chunk);
      });
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0 || bytes > maxBytes + 4) return reject(new Error('Archive SSH command failed'));
        resolve(Buffer.concat(chunks));
      });
      child.stdin.end(JSON.stringify({ method, token, job: job.jobId, shop: job.shopCode, sha256: job.sourceSha256 }));
    });
    return decodeArchiveReply(reply, method);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function decodeArchiveReply(reply, method) {
  const status = reply.subarray(0, 4).toString('ascii');
  if (status === '404\n' && reply.length === 4) return null;
  if (status === '200\n') {
    if (method === 'HEAD' && reply.length === 4) return true;
    if (method === 'GET' && reply.length > 4) return reply.subarray(4);
  }
  throw new Error('Invalid archive reply');
}

module.exports = { decodeArchiveReply, fetchOverSsh };
