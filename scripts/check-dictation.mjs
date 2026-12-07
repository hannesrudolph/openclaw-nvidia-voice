// Read-only post-install smoke check. Run with the same CLI/profile as the Gateway.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function checkDictation(call) {
  const inspection = call(['plugins', 'inspect', 'openclaw-parakeet', '--runtime', '--json']);
  const runtime = inspection.gatewayRuntime;
  if (runtime?.state !== 'active') {
    throw new Error(`Gateway plugin ${runtime?.state ?? 'status unknown'}: ${runtime?.error || 'inspect the live Gateway diagnostics'}`);
  }
  const { transcription } = call(['gateway', 'call', 'talk.catalog', '--json']);
  if (transcription?.activeProvider !== 'parakeet-local' || transcription.ready !== true) {
    throw new Error(`Dictation is not ready with NVIDIA Voice (selected: ${transcription?.activeProvider ?? 'none'}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const profile = process.argv[2];
    checkDictation(args => JSON.parse(execFileSync('openclaw', [...(profile ? ['--profile', profile] : []), ...args], { encoding: 'utf8', timeout: 30000 })));
    console.log('Gateway loaded NVIDIA Voice and reports local dictation ready.');
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
