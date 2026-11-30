'use strict';
const { loadCatalogConfig } = require('./catalogConfig');
const { CatalogHost } = require('./catalogHost');
const { isRemoteId, mergeCatalog } = require('./catalogView');

const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const pathKey = s => process.platform === 'win32' ? path.resolve(s).toLowerCase() : path.resolve(s);

function open(config, state, events) {
    if (!config.publish) return new CatalogHost({ config });
    // Only called AFTER the Rust writer acquired its lock. The publisher reads the
    // migrated schema in a deferred SQLite snapshot; only its separate journal is writable.
    const journal = config.publish.journalPath;
    const realJournal = path.join(fs.realpathSync(path.dirname(journal)), path.basename(journal));
    const protectedFiles = ['', '-wal', '-shm', '-journal'].map(ext => state.dbPath + ext);
    protectedFiles.push(path.join(path.dirname(state.dbPath), path.parse(state.dbPath).name + '.service.lock'));
    if (protectedFiles.some(file => pathKey(file) === pathKey(realJournal))) throw Error('CATALOG_JOURNAL_CONFLICT');
    const reader = new Database(state.dbPath, { readonly: true, fileMustExist: true });
    try {
        const host = new CatalogHost({
            config, events, getStore: () => ({ db: reader, dbPath: state.dbPath }),
            assertOwner() {
                if (state.store?.closed !== false || !state.client?.ready || state.client.closed) {
                    throw Object.assign(Error('BUSY'), { code: 'BUSY' });
                }
            },
            authorize(project) {
                const target = state.resolver.projectRoot(project);
                return target.writable === true && pathKey(target.root) === pathKey(project.root);
            },
        });
        state.catalogReader = reader;
        return host;
    } catch (err) { reader.close(); throw err; }
}

// Read only the identity mappings. Never instantiate ProjectStore against the Rust DB.
// Query after the network await: the rows are identity hints, not write grants.
function mappings(dbPath) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        return db.prepare("SELECT value FROM meta WHERE key GLOB 'project_writer:*'").pluck().all()
            .map(value => JSON.parse(value));
    } finally { db.close(); }
}

function views(gui, acquire, current) {
    const assertLive = state => {
        if (current() !== state || state.catalog?.closed) throw Error('CATALOG_CLOSED');
    };
    const remoteOnly = async (id, fn) => {
        if (!isRemoteId(id)) throw Error('REMOTE_PROJECT_REQUIRED');
        const state = acquire();
        await state.catalogReady;
        assertLive(state);
        if (!state.catalog?.read) throw Error('CATALOG_READ_DISABLED');
        const result = await fn(state.catalog);
        assertLive(state);
        return result;
    };
    return {
        async listUnifiedProjects({ includeDeleted = false, query = '' } = {}) {
            const state = acquire();
            await state.catalogReady;
            assertLive(state);
            const host = state.catalog;
            let remote = [], status = { phase: 'disabled', cached: false, error: null };
            if (host?.read) {
                try {
                    const page = await host.listRemote();
                    remote = page.projects;
                    status = page.status;
                } catch {
                    status = { phase: 'error', cached: false, error: host.browseError || 'CATALOG_READ_FAILED' };
                }
                assertLive(state);
            }
            const local = await gui.listProjects({ includeDeleted: true });
            assertLive(state);
            return {
                projects: mergeCatalog(local, remote, {
                    includeDeleted, query, hubId: host?.client.hubId, localSourceId: host?.sourceId,
                    mappings: remote.length ? mappings(state.dbPath) : [],
                }),
                catalog: status,
            };
        },
        getUnifiedProject: id => isRemoteId(id)
            ? remoteOnly(id, host => host.getRemote(id)) : gui.getProject(id),
        getRemoteCode: (id, options) => remoteOnly(id, host => host.getRemoteCode(id, options)),
    };
}
module.exports = { load: loadCatalogConfig, open, views };
