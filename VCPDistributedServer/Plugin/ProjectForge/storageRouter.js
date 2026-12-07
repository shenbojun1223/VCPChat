'use strict';
const path = require('node:path');

// One backend per host lifecycle. A bad native selection stays failed until cleanup;
// neither an implicit tool call nor an unsupported method can reopen the JS store.
module.exports = function routeStorage(legacy) {
    let selected = null, closing = null, native = null;
    function nativeHost() {
        if (!native) {
            native = require('./nativeHost');
            native.events.on('changed', change => legacy.events.emit('changed', change));
        }
        return native;
    }
    function select(options = {}, deps = {}, initialize = false) {
        if (closing) throw Error('FORGE_CLEANUP_IN_PROGRESS');
        const config = options.config || options;
        const useNative = Object.hasOwn(config, 'PROJECTFORGE_NATIVE_DB_PATH');
        const raw = config.PROJECTFORGE_NATIVE_DB_PATH;
        const key = useNative ? (typeof raw === 'string' && path.isAbsolute(raw) ? path.resolve(raw) : '') : null;
        if (selected && selected.key !== key) throw Error('FORGE_STORAGE_CHANGE_REQUIRES_CLEANUP');
        const slot = selected ||= { key, error: null };
        if (slot.error) throw slot.error;
        try {
            if (!useNative) return initialize ? legacy.initialize(options, deps) : legacy.ensureRuntime(options);
            if (!key) throw Error('NATIVE_DB_PATH_REQUIRED');
            const autoPath=config.AUTORESUME_CONFIG_PATH||'';
            if (Object.hasOwn(slot,'autoPath') && slot.autoPath!==autoPath) throw Error('FORGE_STORAGE_CHANGE_REQUIRES_CLEANUP');
            slot.autoPath=autoPath;
            const catalogPath = config.CATALOG_CONFIG_PATH || '';
            if (Object.hasOwn(slot, 'catalogPath') && slot.catalogPath !== catalogPath) throw Error('FORGE_STORAGE_CHANGE_REQUIRES_CLEANUP');
            slot.catalogPath = catalogPath;
            const host = nativeHost();
            const state = host.ensureRuntime({
                ...options, config,
                workspaceService: options.services?.workspaceService || options.workspaceService || deps.workspaceService,
                logger: options.logger || deps.vcpLogFunctions,
            });
            if (state.autoReady && !slot.autoReady) {
                slot.autoReady=state.autoReady;
                state.autoReady.catch(err=>{slot.error=err;});
            }
            if (state.catalogReady && !slot.catalogReady) {
                slot.catalogReady = state.catalogReady;
                slot.catalogReady.catch(err => { slot.error = err; });
            }
            return initialize ? state.autoReady || state.catalogReady || state : state;
        } catch (err) {
            if (useNative) slot.error = err;
            throw err;
        }
    }
    function current() {
        if (closing) throw Error('FORGE_CLEANUP_IN_PROGRESS');
        if (selected?.error) throw selected.error;
        selected ||= { key: null, error: null };
        return selected.key === null ? legacy : nativeHost();
    }
    const unavailable = name => { throw Error(`NATIVE_CAPABILITY_UNAVAILABLE: ${name}`); };
    const gui = Object.fromEntries(Object.keys(legacy.gui).map(name => [name, (...args) => {
        const api = current().gui;
        return typeof api[name] === 'function' ? api[name](...args) : unavailable(name);
    }]));
    function cleanup() {
        if (closing) return closing;
        const owner = selected && selected.key !== null ? native : legacy;
        // Keep the mode pinned if shutdown failed; don't admit a second backend.
        closing = Promise.resolve(owner?.cleanup()).then(
            value => { selected = null; closing = null; return value; },
            err => { if (selected) selected.error = err; closing = null; throw err; }
        );
        return closing;
    }
    const api = {
        initialize: (opts, deps) => select(opts, deps, true),
        ensureRuntime: opts => opts === undefined && selected ? current().ensureRuntime() : select(opts),
        processToolCall: (...args) => current().processToolCall(...args),
        cleanup, shutdown: cleanup, gui, events: legacy.events,
        _test: {
            ...legacy._test,
            getRuntime: () => selected && selected.key !== null ? native?._test.getRuntime() : legacy._test.getRuntime(),
            resetForTests() {
                if (closing || (selected && selected.key !== null)) return cleanup();
                const result = legacy._test.resetForTests(); selected = null; return result;
            },
        },
    };
    for (const name of Object.keys(legacy)) {
        if (name in api || typeof legacy[name] !== 'function') continue;
        const invoke = (...args) => {
            // Reading status before initialize is not a storage selection.
            if (!selected && !closing && ['whenConfiguredReady', 'whenAutoResumeReady', 'catalogStatus', 'autoResumeStatus'].includes(name)) {
                return legacy[name](...args);
            }
            if (selected?.error && selected.catalogReady && name === 'catalogStatus') return native.catalogStatus();
            const host = current();
            if (host === legacy) return legacy[name](...args);
            if (name === 'whenConfiguredReady') return host.whenConfiguredReady();
            if (name === 'whenAutoResumeReady' || name === 'autoResumeStatus' || name === 'handoffAutoResume') return host[name](...args);
            if (name === 'catalogStatus') return host.catalogStatus();
            return unavailable(name);
        };
        api[name] = legacy[name].constructor?.name === 'AsyncFunction'
            ? async (...args) => invoke(...args)
            : invoke;
    }
    return api;
};
