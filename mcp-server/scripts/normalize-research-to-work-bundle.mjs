import { readFileSync, writeFileSync } from 'node:fs';

const bundlePath = new URL('../research-to-work-cli.js', import.meta.url);
const source = readFileSync(bundlePath, 'utf8');
const normalized = source.replace(/^[ \t]+$/gm, '');
if (normalized !== source) writeFileSync(bundlePath, normalized, 'utf8');
