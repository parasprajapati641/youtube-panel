'use strict';

const fs = require('fs');
const path = require('path');

const WG_DIR = path.resolve(process.cwd(), process.env.PROTON_CONFIG_DIR || 'wg-configs');

if (!fs.existsSync(WG_DIR)) {
  fs.mkdirSync(WG_DIR, { recursive: true });
  console.log(`Created ${WG_DIR}. Put .conf files inside and run again.`);
  process.exit(0);
}

const files = fs.readdirSync(WG_DIR).filter((f) => f.endsWith('.conf') && !/^wgp\d+\.conf$/i.test(f));

for (const file of files) {
  const fullPath = path.join(WG_DIR, file);
  const raw = fs.readFileSync(fullPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const baseName = file.replace(/\.conf$/i, '');
  const prefixMatch = baseName.match(/^([A-Za-z]{2})[-_]/);
  let country = prefixMatch ? prefixMatch[1].toUpperCase() : 'US';
  if (country === 'UK') country = 'GB';

  const endpointLine = lines.find((l) => /^\s*Endpoint\s*=/i.test(l)) || '';
  const endpointHost = (endpointLine.split('=')[1] || '').trim() || baseName;

  const hasServer = /^#\s*server:/im.test(raw);
  const hasCountry = /^#\s*country:/im.test(raw);

  const filtered = lines.filter((l) => !/^#\s*(server|country):/i.test(l.trim()));
  const headerLines = [
    `# server: ${hasServer ? (raw.match(/^#\s*server:\s*(\S+)/im) || [])[1] || endpointHost : endpointHost}`,
    `# country: ${hasCountry ? (raw.match(/^#\s*country:\s*([A-Za-z]{2})/im) || [])[1] || country : country}`,
    '',
  ];

  fs.writeFileSync(fullPath, headerLines.join('\n') + filtered.join('\n').replace(/^\n+/, ''), 'utf8');
  console.log(`Tagged ${file} -> country=${country}`);
}