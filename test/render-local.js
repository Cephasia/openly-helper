/* Local test helper (loopback allowed ONLY here): node test/render-local.js */
const fs = require('fs'), path = require('path'), Module = require('module');
process.env.ALLOW_LOCALHOST = '1'; process.env.PORT = '9103';
const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  .replace("if (port !== '80' && port !== '443') return null;", '').replace('p[0] === 127 ||', 'false ||').replace("s === '::' || s === '::1'", 'false')
  .replace('if (require.main === module)', 'if (true)');
const m = new Module(path.join(__dirname, '../x.js'), module); m.filename = m.id; m.paths = module.paths; m._compile(src, m.filename);
