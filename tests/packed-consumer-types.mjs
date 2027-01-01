import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';

const [directory] = process.argv.slice(2);
assert.ok(directory, 'Usage: pnpm run test:packed-consumer-types <installed-consumer-directory>');

const consumer = realpathSync(directory);
const manifest = JSON.parse(readFileSync(join(consumer, 'package.json'), 'utf8'));
assert.match(manifest.dependencies?.['@xpell/node'] ?? '', /^file:.*\.tgz$/, 'Install XNode from a packed archive');
for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.ok(!Object.hasOwn(manifest[section] ?? {}, '@types/pg'), 'The consumer must get pg declarations through XNode');
}

const installed = realpathSync(join(consumer, 'node_modules', '@xpell', 'node'));
assert.ok(installed.startsWith(join(consumer, 'node_modules') + sep), 'XNode must resolve from the clean consumer');

const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const probe = mkdtempSync(join(consumer, '.xnode-types-'));
try {
    const entry = join(probe, 'index.mts');
    writeFileSync(entry, [
        'import { XNode, XWebServer, type XNodeOptions, type XWebListeningInfo, type XWebStartOptions } from "@xpell/node";',
        'import type { XWebRouteContributor, XWebOwnedUpgradeResource, XWebUpgradeContext, XWebUpgradeContributor } from "@xpell/node";',
        'const route: XWebRouteContributor = app => { app.disable("x-powered-by"); };',
        'const resource: XWebOwnedUpgradeResource = { close() {} };',
        'const upgrade: XWebUpgradeContributor = (context: XWebUpgradeContext) => { context.own(resource); };',
        'export const options: XNodeOptions = { _defer_web_start: true, _pre_routes: [route], _routes: [route] };',
        'export const node: XNode = new XNode();',
        'export const web: XWebServer = new XWebServer();',
        'export function bind(options: XWebStartOptions = { _upgrades: [upgrade] }): Promise<XWebListeningInfo> {',
        '  return node.startWeb(options);',
        '}',
        '',
    ].join('\n'));
    const result = spawnSync(process.execPath, [compiler, '--noEmit', '--strict', '--target', 'ES2022',
        '--module', 'NodeNext', '--moduleResolution', 'NodeNext', entry], { cwd: consumer, stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'The packed XNode declarations must pass strict TypeScript checking');
} finally {
    rmSync(probe, { recursive: true });
}
