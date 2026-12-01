#!/usr/bin/env node
/**
 * Paseo's plugin bundler resolves every static require. ssh2 probes two
 * optional native addons inside try/catch blocks (`cpu-features` and its own
 * `sshcrypto.node`); the bundler has no loader for `.node`, so it fails even
 * though ssh2 has a complete pure-JS fallback.
 *
 * This preparation step removes those two probes from the installed ssh2 copy.
 * ssh2 then uses Node's crypto implementation. It is idempotent and safe to run
 * after every install.
 */

const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')

function patch(relative, pattern, replacement) {
  const file = path.join(root, relative)
  if (!fs.existsSync(file)) {
    console.log(`patch-ssh2: ${relative} not present, skipping`)
    return
  }
  const before = fs.readFileSync(file, 'utf8')
  const after = before.replace(pattern, replacement)
  if (after === before) {
    console.log(`patch-ssh2: ${relative} already patched`)
    return
  }
  fs.writeFileSync(file, after)
  console.log(`patch-ssh2: patched ${relative}`)
}

patch(
  'node_modules/ssh2/lib/protocol/constants.js',
  /let cpuInfo;\s*try \{\s*cpuInfo = require\('cpu-features'\)\(\);\s*\} catch \{\}/,
  'let cpuInfo;',
)

const cryptoProbe = `try {
  binding = require('./crypto/build/Release/sshcrypto.node');
  ({ AESGCMCipher, ChaChaPolyCipher, GenericCipher,
     AESGCMDecipher, ChaChaPolyDecipher, GenericDecipher } = binding);
} catch {}`

const cryptoFile = path.join(root, 'node_modules/ssh2/lib/protocol/crypto.js')
if (fs.existsSync(cryptoFile)) {
  const before = fs.readFileSync(cryptoFile, 'utf8')
  if (before.includes(cryptoProbe)) {
    fs.writeFileSync(cryptoFile, before.replace(cryptoProbe, '// native sshcrypto probe removed for the Paseo bundler (pure-JS crypto).'))
    console.log('patch-ssh2: patched node_modules/ssh2/lib/protocol/crypto.js')
  } else {
    console.log('patch-ssh2: node_modules/ssh2/lib/protocol/crypto.js already patched')
  }
} else {
  console.log('patch-ssh2: node_modules/ssh2/lib/protocol/crypto.js not present, skipping')
}


// The Emscripten poly1305 module and the Windows Pageant helper reference
// CommonJS `__dirname`, which the Paseo server bundle runs as ESM without.
function prepend(relative, text) {
  const file = path.join(root, relative)
  if (!fs.existsSync(file)) {
    console.log(`patch-ssh2: ${relative} not present, skipping`)
    return
  }
  const before = fs.readFileSync(file, 'utf8')
  if (before.startsWith(text)) {
    console.log(`patch-ssh2: ${relative} already shimmed`)
    return
  }
  fs.writeFileSync(file, text + before)
  console.log(`patch-ssh2: shimmed ${relative}`)
}

prepend(
  'node_modules/ssh2/lib/protocol/crypto/poly1305.js',
  "var __dirname = process.cwd();\nvar __filename = '';\n",
)
prepend('node_modules/ssh2/lib/agent.js', "var __dirname = process.cwd();\n")

const agentFile = path.join(root, 'node_modules/ssh2/lib/agent.js')
if (fs.existsSync(agentFile)) {
  const before = fs.readFileSync(agentFile, 'utf8')
  const from = "const EXEPATH = resolve(__dirname, '..', 'util/pagent.exe');"
  const to = "const EXEPATH = process.env.PASEO_SSH_PAGEANT_PATH || resolve(process.cwd(), 'pagent.exe');"
  if (before.includes(from)) {
    fs.writeFileSync(agentFile, before.replace(from, to))
    console.log('patch-ssh2: patched Pageant executable path')
  }
}
