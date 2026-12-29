// Development-only renderer: npm install --no-save @resvg/resvg-js@2.6.2
// node tools/icons/render-brand.cjs [absolute path to @resvg/resvg-js]
const fs = require('node:fs');
const path = require('node:path');
const { Resvg } = require(process.argv[2] || '@resvg/resvg-js');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'assets/branding/macdesk-silver.svg'));
const output = new Resvg(source, { fitTo: { mode: 'width', value: 512 } }).render().asPng();
fs.writeFileSync(path.join(root, 'assets/branding/macdesk-silver.png'), output);
console.log('Rendered silver brand at 512x512');
