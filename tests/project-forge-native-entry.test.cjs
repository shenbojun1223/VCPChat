'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const base = path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge');
const load = createRequire(path.join(base, 'ProjectForgeService.js'));
const entry = load('./ProjectForgeService');
const { ProjectStore } = load('./store');
const binary = path.join(base, 'bin', `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'projectforge-storage.exe' : 'projectforge-storage');

// Separate Node process, same bridge/config/dispatch as the stdio MCP server.
function mcp(configFile, write) {
    const script = `
        const {loadConfig,createBridge}=require('./mcpbridge/bridge.cjs');
        (async () => {
            const bridge=createBridge(loadConfig(process.argv[1]),require('./ProjectForgeService'));
            try {
                const res=await bridge.call(process.argv[2]==='write'?'pf_update_todos':'pf_list_workspaces',
                    process.argv[2]==='write'?{projectId:'pdemo',add:'entry handoff'}:{});
                console.log('MCP_RESULT '+JSON.stringify(res));
            } finally { await bridge.close(); }
        })().catch(e=>{console.error(e.message);process.exitCode=1});`;
    const proc = spawnSync(process.execPath, ['-e', script, configFile, write ? 'write' : 'read'], {
        cwd: base, encoding: 'utf8', timeout: 12000, windowsHide: true,
    });
    assert.equal(proc.error, undefined);
    assert.equal(proc.status, 0, proc.stderr);
    const result = proc.stdout.split(/\r?\n/).find(line => line.startsWith('MCP_RESULT '));
    assert.ok(result, proc.stderr);
    return JSON.parse(result.slice(11));
}

test('GUI and independent MCP use one native DB, with exclusive ownership and no legacy fallback',
    { skip: !fs.existsSync(binary), timeout: 40000 }, async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-entry-'));
    t.after(async () => { try { await entry.cleanup(); } finally { fs.rmSync(tmp, { recursive: true, force: true }); } });
    const root = path.join(tmp, 'work'), db = path.join(tmp, 'native.db'), old = path.join(tmp, 'legacy.db');
    fs.mkdirSync(root);
    const seed = spawnSync(binary, ['--storage-service', '--db', db], {
        input: [
            { id: 1, method: 'store.createProject', params: { projectId:'pdemo', operationId:'entry-seed', name:'entry fixture', workspaceId:'w', workspaceAlias:'work', root } },
            { id: 2, method: 'shutdown' },
        ].map(x=>JSON.stringify(x)).join('\n')+'\n', encoding: 'utf8', timeout: 8000,
    });
    assert.equal(seed.status, 0, seed.stderr);
    assert.ok(seed.stdout.trim().split(/\r?\n/).map(JSON.parse).some(x=>x.id===1 && x.ok), seed.stdout);
    assert.throws(()=>new ProjectStore(db), /NATIVE_STORE_OWNED|belongs to the Rust service/);
    const ws = { id:'w', alias:'work', path:root, enabled:true };
    const options = { config:{ PROJECTFORGE_NATIVE_DB_PATH:db, AST_INDEX_ENABLED:false },
        workspaceService:{ list:()=>[ws], getActiveWorkspaceId:()=>ws.id } };
    const cfg = path.join(tmp,'mcp.json');
    fs.writeFileSync(cfg, JSON.stringify({ nativeDbPath:db, workspaces:[ws] }));
    entry.catalogStatus(); // event/status consumers may load before the plugin.
    entry.initialize(options);
    const unified = await entry.gui.listUnifiedProjects({query:'pdemo'});
    assert.deepEqual(unified.projects.map(p=>p.id), ['pdemo']);
    assert.equal(unified.catalog.phase,'disabled');
    assert.deepEqual((await entry.gui.listProjects()).map(p=>p.id), ['pdemo']);
    assert.equal(entry.ensureRuntime(options).dbPath, fs.realpathSync(db));
    assert.throws(()=>entry.ensureRuntime({config:{PROJECTFORGE_DB_PATH:old}}), /STORAGE_CHANGE_REQUIRES_CLEANUP/);
    assert.throws(()=>entry.processToolCall({command:'Bash'}), /NATIVE_EXTERNAL_WRITER_NOT_ATTACHED/);
    await assert.rejects(async()=>entry.processToolCall({command:'BeginCapture',projectId:'pdemo'}), /NATIVE_CAPTURE_NOT_ATTACHED/);
    const busy = mcp(cfg, false);
    assert.equal(busy.isError, true, JSON.stringify(busy));
    assert.match(busy.content[0].text, /already owned/i);
    assert.equal((await entry.gui.getProject('pdemo')).todos.length, 0);
    await entry.cleanup();
    const written = mcp(cfg, true);
    assert.ok(!written.isError, JSON.stringify(written));
    entry.ensureRuntime(options);
    assert.deepEqual((await entry.gui.getProject('pdemo')).todos.map(t=>t.title), ['entry handoff']);
    assert.equal(fs.existsSync(old),false);
});

test('invalid explicit native mode never falls back, even on a later implicit tool call', async t=>{
    t.after(()=>entry.cleanup());
    assert.throws(()=>entry.initialize({PROJECTFORGE_NATIVE_DB_PATH:'relative.db'}), /NATIVE_DB_PATH_REQUIRED/);
    assert.throws(()=>entry.processToolCall({command:'ListWorkspaces'}), /NATIVE_DB_PATH_REQUIRED/);
    assert.throws(()=>entry.initialize({}), /STORAGE_CHANGE_REQUIRES_CLEANUP/);
});
