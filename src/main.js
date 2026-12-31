'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FORMATTER_REPOSITORY = 'soulteary/nginx-formatter';
const DEFAULT_VERSION = 'v2.6.6';
const PINNED_CHECKSUMS = Object.freeze({
  'v2.6.6/darwin-amd64': '7f55fc55cf17e795b042ed76ad0095fcd3db512a074a758e5ef37c555249032a',
  'v2.6.6/darwin-arm64': '07f741be9984bfe4caa9c57470dcd105d79d4b1306f8d580214e19c9120c5222',
  'v2.6.6/linux-amd64': 'e0703e097b01b62468ef43e7cf78473a9b6e96293ac4da357f27daef0a833fdd',
  'v2.6.6/linux-arm64': 'd2b52a9db594a176ac05a58ab063c46bd41925bc3be375b61a9e7e10707bc70b',
  'v2.6.3/darwin-amd64': '3538e8d1d9d0803ca7d5d306555a0dafac0f9562fb4670ea5bb5fc2ccaf22a1e',
  'v2.6.3/darwin-arm64': '9c4817c57e0c51a30f236201acf448428ecf220eb23f6b0a854c9a95b46104c9',
  'v2.6.3/linux-amd64': 'dead22abe88c36c41f95937d1ae4f4c270de77473d3eb7dc15f9796844a38b27',
  'v2.6.3/linux-arm64': 'fe6b7b4e24dda843163586420db135ebfe5d37f57b5df9c56a5dc40748dbff3d',
  'v2.6.1/darwin-amd64': '1734e241dc46eaaaf164dacfcca412f6242867dfd39e96a87bf1ad30b77b8ba9',
  'v2.6.1/darwin-arm64': '33aecad6a017ed99c5d006cc01ecb023c4caf62bb5ec0a1bc910c4b6ae305377',
  'v2.6.1/linux-amd64': '31da58f4b873e5c4337673cb3262963f5bd0b5afd5bbd11e9a33c4c363273737',
  'v2.6.1/linux-arm64': '8e82d034828368007fe55c8505e11626107015a548820c9b9b1da4e2e0e87339',
  'v2.3.0/darwin-amd64': 'c5e4fbedb61c36fbbb3e222afab12aac3e99b88fe146e9b1e815436519051b24',
  'v2.3.0/darwin-arm64': '33c77b08fe22ba5efa65e7bab411f4a9f1dd4402ee07f6e68501b27a99bdf554',
  'v2.3.0/linux-amd64': 'bb4cc47079432d4965e0b7106f6351a3a78b95122733665a66625576b216ece8',
  'v2.3.0/linux-arm64': '73500dc998744b4198aa5a9a5213b9b1d6bee77feabde2557e9dd1f9723163c7',
});

function getInput(name, defaultValue = '') {
  const value = process.env[`INPUT_${name.toUpperCase().replace(/ /g, '_')}`];
  return value === undefined || value.trim() === '' ? defaultValue : value.trim();
}

const DEFAULT_EXTENSIONS = Object.freeze(['.conf']);

// Directory mode only ever looked at ".conf". Anything else -- an
// extension-less include, a ".nginx", a "conf.d/upstream" -- was skipped in
// silence, so "check mode passed" quietly meant "the .conf files are
// formatted" rather than "this directory is formatted". The set is now
// configurable, and the resolved list is logged so the scope of a passing
// check is visible rather than assumed.
function normalizeExtensions(value) {
  const parts = String(value)
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '');
  if (parts.length === 0) {
    throw new Error('extensions must list at least one file extension');
  }
  const seen = [];
  for (const part of parts) {
    if (part.includes('/') || part.includes('\\')) {
      throw new Error(`extensions must not contain a path separator: ${part}`);
    }
    const withDot = part.startsWith('.') ? part : `.${part}`;
    if (withDot === '.') {
      throw new Error('extensions must not be a bare dot');
    }
    if (!seen.includes(withDot)) seen.push(withDot);
  }
  return seen;
}

function parseBoolean(value, name) {
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`${name} must be true or false`);
}

function normalizeVersion(value) {
  const normalized = value.startsWith('v') ? value : `v${value}`;
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new Error('version must be a semantic release version such as v2.6.1');
  }
  return normalized;
}

function resolvePlatform() {
  const platforms = { linux: 'linux', darwin: 'darwin' };
  const architectures = { x64: 'amd64', arm64: 'arm64' };
  const platform = platforms[process.platform];
  const architecture = architectures[process.arch];

  if (!platform || !architecture) {
    throw new Error(
      `Unsupported runner: ${process.platform}/${process.arch}. ` +
        'nginx-formatter publishes Linux and macOS binaries for x64 and arm64 runners.',
    );
  }
  return { platform, architecture };
}

function resolveWorkspaceTarget(workspace, inputPath) {
  const workspacePath = fs.realpathSync(path.resolve(workspace));
  const requested = path.resolve(workspacePath, inputPath);
  const lexicalRelative = path.relative(workspacePath, requested);

  if (
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRelative)
  ) {
    throw new Error(`path must stay inside GITHUB_WORKSPACE: ${inputPath}`);
  }
  if (!fs.existsSync(requested)) {
    throw new Error(`path does not exist: ${inputPath}`);
  }
  const target = fs.realpathSync(requested);
  const canonicalRelative = path.relative(workspacePath, target);
  if (
    canonicalRelative === '..' ||
    canonicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(canonicalRelative)
  ) {
    throw new Error(`path resolves outside GITHUB_WORKSPACE: ${inputPath}`);
  }
  return { target, relative: lexicalRelative || '.' };
}

function normalizeIndentChar(value) {
  const supported = new Map([
    ['space', 'space'],
    ['tab', 'tab'],
    ['\\s', 'space'],
    ['\\t', 'tab'],
  ]);
  const normalized = supported.get(value);
  if (!normalized) throw new Error('indent-char must be space, tab, \\s, or \\t');
  return normalized;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function download(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'nginx-format-action' },
  });
  if (!response.ok) {
    throw new Error(`download failed (${response.status}): ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function checksumFor(checksums, assetName) {
  for (const line of checksums.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match && match[2] === assetName) return match[1].toLowerCase();
  }
  throw new Error(`checksum not found for ${assetName}`);
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    stdio: options.quiet ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.quiet ? `\n${result.stderr || result.stdout || ''}` : '';
    throw new Error(`${path.basename(command)} exited with code ${result.status}${detail}`);
  }
  return result;
}

function findFormatterBinary(root) {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(candidate);
      if (entry.isFile() && entry.name === 'nginx-formatter') return candidate;
    }
  }
  throw new Error('nginx-formatter binary was not present in the release archive');
}

async function installFormatter(version) {
  if (process.env.NGINX_FORMATTER_BINARY) {
    const configured = path.resolve(process.env.NGINX_FORMATTER_BINARY);
    if (!fs.existsSync(configured)) throw new Error('NGINX_FORMATTER_BINARY does not exist');
    return configured;
  }

  const { platform, architecture } = resolvePlatform();
  const plainVersion = version.slice(1);
  const assetName = `nginx-formatter_${plainVersion}_${platform}_${architecture}.tar.gz`;
  const baseUrl = `https://github.com/${FORMATTER_REPOSITORY}/releases/download/${version}`;
  const toolRoot = process.env.RUNNER_TOOL_CACHE || path.join(os.tmpdir(), 'nginx-format-action-cache');
  const installDir = path.join(toolRoot, 'nginx-formatter', version, `${platform}-${architecture}`);
  const binary = path.join(installDir, 'nginx-formatter');
  const verified = path.join(installDir, '.verified');

  if (fs.existsSync(binary) && fs.existsSync(verified)) return binary;

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-formatter-install-'));
  try {
    const [archive, checksumData] = await Promise.all([
      download(`${baseUrl}/${assetName}`),
      download(`${baseUrl}/nginx-formatter_${plainVersion}_checksums.txt`),
    ]);
    const expected = checksumFor(checksumData.toString('utf8'), assetName);
    const actual = sha256(archive);
    if (actual !== expected) {
      throw new Error(`checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`);
    }
    const pinned = PINNED_CHECKSUMS[`${version}/${platform}-${architecture}`];
    if (pinned && actual !== pinned) {
      throw new Error(`pinned checksum mismatch for ${assetName}: expected ${pinned}, got ${actual}`);
    }

    const archivePath = path.join(staging, assetName);
    const extractDir = path.join(staging, 'extract');
    fs.writeFileSync(archivePath, archive);
    fs.mkdirSync(extractDir);
    runCommand('tar', ['-xzf', archivePath, '-C', extractDir], { quiet: true });
    const extracted = findFormatterBinary(extractDir);

    fs.mkdirSync(installDir, { recursive: true });
    fs.copyFileSync(extracted, binary);
    fs.chmodSync(binary, 0o755);
    fs.writeFileSync(verified, `${actual}\n`, { mode: 0o600 });
    return binary;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function matchesExtension(name, extensions) {
  const lowered = name.toLowerCase();
  return extensions.some((extension) => lowered.endsWith(extension));
}

function listConfigFiles(root, extensions = DEFAULT_EXTENSIONS) {
  const files = [];
  const pending = [''];
  while (pending.length > 0) {
    const relativeDir = pending.pop();
    const absoluteDir = path.join(root, relativeDir);
    const entries = fs
      .readdirSync(absoluteDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = path.join(relativeDir, entry.name);
      if (entry.isDirectory()) pending.push(relative);
      if (entry.isFile() && matchesExtension(entry.name, extensions)) files.push(relative);
    }
  }
  return files.sort();
}

function prepareFormattedCopy(target, binary, indent, indentChar, extensions = DEFAULT_EXTENSIONS) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-format-action-'));
  try {
    const stat = fs.statSync(target);
    const copied = path.join(tempRoot, stat.isDirectory() ? 'config' : path.basename(target));

    if (stat.isDirectory()) {
      fs.mkdirSync(copied);
      const selected = listConfigFiles(target, extensions);
      for (const relative of selected) {
        const source = path.join(target, relative);
        const destination = path.join(copied, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
      }
      // Format each selected file individually rather than handing the whole
      // directory to the formatter. `format --input <dir>` walks with a
      // hard-coded suffix filter upstream --
      //
      //     if !strings.HasSuffix(rel, ".conf") { return nil }
      //     (nginx-formatter internal/updater/updater.go, UpdateConfInDir)
      //
      // so a widened `extensions` set would copy a .nginx file in, leave it
      // unformatted, compare it against an identical source and report
      // `changed: false` -- while the scope log claimed it had been checked.
      // That is worse than not scanning it at all. The single-file entry point
      // is documented upstream as the one that "does not filter by the .conf
      // suffix, so any file can be formatted", and applies the same
      // transformation, so .conf results are unchanged.
      for (const relative of selected) {
        runCommand(binary, [
          'format',
          '--input',
          path.join(copied, relative),
          '--indent',
          String(indent),
          '--char',
          indentChar,
        ]);
      }
    } else if (stat.isFile()) {
      fs.copyFileSync(target, copied);
      runCommand(binary, [
        'format',
        '--input',
        copied,
        '--indent',
        String(indent),
        '--char',
        indentChar,
      ]);
    } else {
      throw new Error('path must refer to a regular file or directory');
    }
    return { tempRoot, copied, isDirectory: stat.isDirectory() };
  } catch (error) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

function changedFiles(target, copied, isDirectory, extensions = DEFAULT_EXTENSIONS) {
  const candidates = isDirectory ? listConfigFiles(target, extensions) : [''];
  return candidates.filter((relative) => {
    const sourceFile = relative ? path.join(target, relative) : target;
    const formattedFile = relative ? path.join(copied, relative) : copied;
    return !fs.existsSync(formattedFile) || !fs.readFileSync(sourceFile).equals(fs.readFileSync(formattedFile));
  });
}

function atomicReplace(source, destination) {
  const stat = fs.statSync(destination);
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.nginx-format-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    fs.copyFileSync(source, temporary);
    fs.chmodSync(temporary, stat.mode & 0o777);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function applyChanges(target, copied, isDirectory, files) {
  for (const relative of files) {
    const destination = relative ? path.join(target, relative) : target;
    const source = relative ? path.join(copied, relative) : copied;
    atomicReplace(source, destination);
  }
}

function escapeWorkflow(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function annotate(level, message, file) {
  const property = file ? ` file=${escapeWorkflow(file)}` : '';
  console.log(`::${level}${property}::${escapeWorkflow(message)}`);
}

function setOutput(name, value) {
  const stringValue = String(value);
  if (!process.env.GITHUB_OUTPUT) {
    console.log(`::set-output name=${name}::${escapeWorkflow(stringValue)}`);
    return;
  }
  const delimiter = `nginx_format_${crypto.randomBytes(8).toString('hex')}`;
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `${name}<<${delimiter}\n${stringValue}\n${delimiter}\n`,
    'utf8',
  );
}

function writeSummary(mode, version, files) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const status = files.length === 0 ? 'No formatting changes' : `${files.length} file(s) changed`;
  const rows = [
    '### Nginx Format',
    '',
    '| Mode | Formatter | Result |',
    '| --- | --- | --- |',
    `| ${mode} | ${version} | ${status} |`,
    '',
  ];
  if (files.length > 0) {
    rows.push('<details><summary>Changed files</summary>', '');
    for (const file of files) rows.push(`- \`${file.replace(/`/g, '\\`')}\``);
    rows.push('', '</details>', '');
  }
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${rows.join('\n')}\n`, 'utf8');
}

async function main() {
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const inputPath = getInput('path', '.');
  const mode = getInput('mode', 'check').toLowerCase();
  const indentText = getInput('indent', '2');
  const indentChar = normalizeIndentChar(getInput('indent-char', 'space'));
  const version = normalizeVersion(getInput('version', DEFAULT_VERSION));
  const annotations = parseBoolean(getInput('annotations', 'true'), 'annotations');
  const extensions = normalizeExtensions(getInput('extensions', DEFAULT_EXTENSIONS.join(',')));

  if (!['check', 'write'].includes(mode)) throw new Error('mode must be check or write');
  if (!/^\d+$/.test(indentText) || Number(indentText) < 1 || Number(indentText) > 16) {
    throw new Error('indent must be an integer between 1 and 16');
  }
  const { target, relative } = resolveWorkspaceTarget(workspace, inputPath);
  const binary = await installFormatter(version);
  const formatted = prepareFormattedCopy(target, binary, Number(indentText), indentChar, extensions);

  try {
    const differences = changedFiles(target, formatted.copied, formatted.isDirectory, extensions);
    if (formatted.isDirectory) {
      // A passing check only covers what was scanned, so state the scope.
      const scanned = listConfigFiles(target, extensions).length;
      console.log(`Scanned ${scanned} file(s) under ${relative} matching: ${extensions.join(', ')}`);
    }
    const displayFiles = differences.map((file) => {
      if (!file) return relative;
      return relative === '.' ? file : path.join(relative, file);
    });

    setOutput('changed', differences.length > 0 ? 'true' : 'false');
    setOutput('changed-files', displayFiles.join('\n'));
    setOutput('formatter-version', version);
    writeSummary(mode, version, displayFiles);

    if (mode === 'write' && differences.length > 0) {
      applyChanges(target, formatted.copied, formatted.isDirectory, differences);
      if (annotations) {
        for (const file of displayFiles.slice(0, 20)) annotate('notice', 'Formatted Nginx configuration', file);
      }
      return;
    }

    if (mode === 'check' && differences.length > 0) {
      if (annotations) {
        for (const file of displayFiles.slice(0, 20)) annotate('error', 'Nginx configuration is not formatted', file);
      }
      throw new Error(`${differences.length} Nginx configuration file(s) require formatting`);
    }
  } finally {
    fs.rmSync(formatted.tempRoot, { recursive: true, force: true });
  }
}

async function run() {
  try {
    await main();
  } catch (error) {
    annotate('error', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  applyChanges,
  changedFiles,
  checksumFor,
  DEFAULT_EXTENSIONS,
  listConfigFiles,
  normalizeExtensions,
  main,
  normalizeIndentChar,
  normalizeVersion,
  parseBoolean,
  PINNED_CHECKSUMS,
  prepareFormattedCopy,
  resolvePlatform,
  resolveWorkspaceTarget,
  run,
  sha256,
};
