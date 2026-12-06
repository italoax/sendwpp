import fs from 'node:fs';
import path from 'node:path';

function registeredSession(directory) {
  try {
    const credentials = JSON.parse(fs.readFileSync(path.join(directory, 'creds.json'), 'utf8'));
    // O pareamento por QR salva me.id, mas pode manter registered=false.
    return credentials.registered === true || (typeof credentials.me?.id === 'string' && credentials.me.id.length > 0);
  } catch {
    return false;
  }
}

function countRegisteredSessions(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => registeredSession(path.join(directory, entry.name)))
      .length;
  } catch {
    return 0;
  }
}

function copyPrivateDirectory(source, destination) {
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyPrivateDirectory(from, to);
    else if (entry.isFile()) {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(to, 0o600);
    }
  }
}

// Importa somente sessões vinculadas, sem substituir credenciais persistentes.
// As versões antigas permanecem intactas para permitir recuperação.
export function recoverSessions(destination, sources) {
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  let recovered = 0;
  for (const source of sources) {
    if (path.resolve(source) === path.resolve(destination) || !fs.existsSync(source)) continue;
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const from = path.join(source, entry.name);
      const to = path.join(destination, entry.name);
      if (fs.existsSync(to) || !registeredSession(from)) continue;
      const staging = fs.mkdtempSync(path.join(destination, '.recover-'));
      copyPrivateDirectory(from, staging);
      try {
        fs.renameSync(staging, to);
        recovered++;
      } catch (error) {
        // Dois processos podem iniciar durante a troca de versão da hospedagem.
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !registeredSession(to)) throw error;
      }
    }
  }
  return recovered;
}

export function sessionStorageDirectory(configured = 'sessions') {
  const root = fs.realpathSync(process.cwd());
  const hosting = root.replace(/\\/g, '/').match(/^(\/home\/[^/]+\/domains\/[^/]+)\/hbuilds\/(?:versions\/[^/]+|current)\/nodejs\/?$/);
  if (!hosting) return path.resolve(root, configured);
  const siteRoot = hosting[1];
  const versionsRoot = path.join(siteRoot, 'hbuilds', 'versions');
  const destination = path.isAbsolute(configured) && !configured.startsWith(path.join(siteRoot, 'hbuilds') + path.sep)
    ? configured
    : path.join(siteRoot, '.sendwpp', 'sessions');
  const versions = fs.existsSync(versionsRoot)
    ? fs.readdirSync(versionsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(versionsRoot, entry.name, 'nodejs'))
      .filter(directory => fs.existsSync(directory))
      .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)
    : [];
  const relative = path.isAbsolute(configured) ? 'sessions' : configured;
  const sources = [path.resolve(root, configured), ...versions.map(version => path.resolve(version, relative))];
  const recovered = recoverSessions(destination, sources);
  const available = countRegisteredSessions(destination);
  console.log(`Armazenamento persistente do WhatsApp pronto; sessões vinculadas na persistência: ${available}; recuperadas de versões antigas: ${recovered}.`);
  if (!available) {
    console.log('Diagnóstico do armazenamento de sessões:', JSON.stringify({
      root, configured, versions: versions.length,
      sources: sources.map(directory => ({ directory, exists: fs.existsSync(directory),
        entries: fs.existsSync(directory) ? fs.readdirSync(directory).length : 0 })),
    }));
  }
  return destination;
}
