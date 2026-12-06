'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const entry = path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge/nativeHost.js');
const source = fs.readFileSync(entry, 'utf8');

// Each case gets the production module and its own queue. Seed only the private
// runtime; initialize() would open a real database and is not under test here.
function fixture(disposeError, evalError) {
    const events = [];
    const warnings = [];
    const logger = { warn: (...args) => warnings.push(args) };
    const state = {
        controllers: new Set([{ abort() { events.push('abort'); } }]),
        catalog: { async stop() { events.push('catalog'); } },
        auto: { async stop() { events.push('auto'); if (disposeError) throw disposeError; } },
        catalogReader: { close() { events.push('reader'); } },
        store: { async close() { events.push('store'); } },
        indexer: { async stop() { events.push('indexer'); } },
        logger,
    };
    const imports = new Map([
        ['node:events', require('node:events')], ['node:path', path],
        ['node:fs/promises', {}], ['node:crypto', {}],
        ['./workspace', {}], ['./indexerClient', {}], ['./rustStore', {}],
        ['./nativeService', {}], ['./args', {}], ['./nativeCatalog', { views: () => ({}) }],
        ['./evalSymbol', { async cleanup() { events.push('eval'); if (evalError) throw evalError; } }],
    ]);
    const mod = { exports: {} };
    const context = vm.createContext({
        module: mod, exports: mod.exports, __dirname: path.dirname(entry), __filename: entry,
        fixtureState: state, console: logger,
        require(name) {
            assert.ok(imports.has(name), `Unexpected dependency in cleanup fixture: ${name}`);
            return imports.get(name);
        },
    });
    vm.runInContext(source, context, { filename: entry });
    vm.runInContext('runtime = fixtureState;', context);
    return { host: mod.exports, events, warnings };
}

for (const disposeFails of [false, true]) {
    for (const evalFails of [false, true]) {
        test(`native cleanup: disposeFails=${disposeFails}, evalFails=${evalFails}`, async () => {
            const first = disposeFails ? Object.assign(new Error('capture remains open'), { code: 'OPEN_CAPTURE' }) : null;
            const second = evalFails ? new Error('synthetic evaluation cleanup failure') : null;
            const { host, events, warnings } = fixture(first, second);
            if (first || second) {
                await assert.rejects(host.cleanup(), error => error === (first || second));
            } else {
                await host.cleanup();
            }
            assert.deepEqual(events, ['abort', 'catalog', 'auto', 'reader', 'store', 'indexer', 'eval']);
            assert.equal(warnings.length, first && second ? 1 : 0);
            if (first && second) assert.match(String(warnings[0][0]), /ES\.cleanup/);
        });
    }
}