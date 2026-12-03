// Checks WebsiteRewriteFunction in website.yaml against the URL shapes the
// site actually serves. The function stands in for behaviour the S3 website
// endpoint used to provide, so a mistake here is a broken site rather than a
// broken deploy: every page request passes through it.
//
// Run from the repository root:  node infrastructure/test-website-function.js
//
// The code is read out of the template rather than kept in a second file, so
// there is nothing to keep in step.

const fs = require('fs');
const path = require('path');

const TEMPLATE = path.join(__dirname, 'website.yaml');

function extractFunctionCode(yaml) {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => /^\s*FunctionCode:\s*\|\s*$/.test(l));
  if (start === -1) {
    throw new Error('FunctionCode block not found in ' + TEMPLATE);
  }
  const indent = lines[start].match(/^(\s*)/)[1].length + 2;
  const body = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (line.match(/^(\s*)/)[1].length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

const code = extractFunctionCode(fs.readFileSync(TEMPLATE, 'utf8'));
const handler = new Function(code + '; return handler;')();

const SLACK =
  'https://join.slack.com/t/openchami/shared_invite/' +
  'zt-2xn9wctqq-tptRqPUeFQtTsENRkrCkBg';
const DELL = 'https://www.openchami.org/announcements/dell-joins-openchami/';

// [request uri, expected kind, expected result]
const cases = [
  // Directory requests must reach an index document.
  ['/', 'rewrite', '/index.html'],
  ['/docs/', 'rewrite', '/docs/index.html'],
  ['/docs', 'rewrite', '/docs/index.html'],
  ['/docs/guides/getting_started/', 'rewrite',
    '/docs/guides/getting_started/index.html'],

  // Real files must pass through untouched.
  ['/css/style.css', 'pass', '/css/style.css'],
  ['/images/logo.png', 'pass', '/images/logo.png'],
  ['/sitemap.xml', 'pass', '/sitemap.xml'],
  ['/index.html', 'pass', '/index.html'],
  ['/docs/index.html', 'pass', '/docs/index.html'],

  // The four former bucket routing rules.
  ['/github', 'redirect', 'https://github.com/openchami'],
  ['/github/', 'redirect', 'https://github.com/openchami'],
  ['/slack', 'redirect', SLACK],
  ['/announcements/2025/06/dell-joins-openchami', 'redirect', DELL],
  ['/blog/2025/04/dell-joins-openchami', 'redirect', DELL],

  // The destination of the two legacy rules must not itself redirect, or the
  // redirect would loop.
  ['/announcements/dell-joins-openchami/', 'rewrite',
    '/announcements/dell-joins-openchami/index.html'],

  // Unrelated content under the same prefixes must be unaffected.
  ['/blog/2026/01/something/', 'rewrite', '/blog/2026/01/something/index.html'],
  ['/announcements/', 'rewrite', '/announcements/index.html'],
];

let failures = 0;
for (const [uri, wantKind, want] of cases) {
  const out = handler({ request: { uri, headers: {} } });
  let got;
  let gotKind;
  if (out.statusCode) {
    gotKind = 'redirect';
    got = out.headers.location.value;
  } else {
    got = out.uri;
    gotKind = got === uri ? 'pass' : 'rewrite';
  }
  const ok = got === want && gotKind === wantKind;
  if (!ok) {
    failures++;
    console.error(
      `FAIL ${uri}\n  expected [${wantKind}] ${want}\n  got      [${gotKind}] ${got}`
    );
  }
}

if (failures) {
  console.error(`\n${failures} of ${cases.length} cases failed`);
  process.exit(1);
}
console.log(`all ${cases.length} cases pass`);
