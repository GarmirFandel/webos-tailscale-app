#!/usr/bin/env node
// Writes the Homebrew Channel metadata for a release, next to the built IPK:
//   dist/manifest.json  package manifest (also attached to the GitHub release)
//   dist/apps.json      repository index for Homebrew Channel's "Add repository"
// The index embeds the manifest: Homebrew Channel reads it from the TV's web
// app, and GitHub release assets cannot be fetched from there (no CORS).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO = process.env.GITHUB_REPOSITORY || 'GarmirFandel/webos-tailscale-manager';
const root = path.join(__dirname, '..');
const appinfo = JSON.parse(fs.readFileSync(path.join(root, 'app', 'appinfo.json'), 'utf8'));
const tag = 'v' + appinfo.version;
const ipkName = `${appinfo.id}_${appinfo.version}_all.ipk`;
const ipkPath = path.join(root, 'dist', ipkName);
const ipk = fs.readFileSync(ipkPath);

const manifest = {
  id: appinfo.id,
  version: appinfo.version,
  type: appinfo.type,
  title: appinfo.title,
  appDescription: appinfo.appDescription,
  iconUri: `https://raw.githubusercontent.com/${REPO}/main/assets/icon160.png`,
  sourceUrl: `https://github.com/${REPO}`,
  rootRequired: true,
  ipkUrl: `https://github.com/${REPO}/releases/download/${tag}/${ipkName}`,
  ipkHash: { sha256: crypto.createHash('sha256').update(ipk).digest('hex') },
  ipkSize: ipk.length
};

const index = {
  paging: { page: 1, count: 1, maxPage: 1, itemsTotal: 1, prevUrl: null, nextUrl: null },
  packages: [{
    id: manifest.id,
    title: manifest.title,
    iconUri: manifest.iconUri,
    manifestUrl: `https://github.com/${REPO}/releases/download/${tag}/manifest.json`,
    manifest: manifest,
    pool: 'main',
    category: 'utility',
    // The UI uses CSS grid (Chromium 57+), so webOS 5 or later.
    requirements: { webosRelease: '>=5.0' },
    shortDescription: 'Unofficial: see and control Tailscale on a rooted TV, and keep it updated'
  }]
};

fs.writeFileSync(path.join(root, 'dist', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(root, 'dist', 'apps.json'), JSON.stringify(index, null, 2) + '\n');
console.log(`Wrote dist/manifest.json and dist/apps.json for ${ipkName}`);
