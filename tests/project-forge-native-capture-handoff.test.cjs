'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { NativeDailyAuto } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeDailyAuto');

test('open Capture defers publication, not renewal; manual handoff remains usable after Finish', async t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE captures(project_id TEXT, status TEXT);
        INSERT INTO captures VALUES ('local','open'),('other','open');
        CREATE TABLE sync_meta(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO sync_meta VALUES('auto_lease_request','fixture');`);
    const calls = [];
    const writer = {
        renew: async () => { calls.push('renew'); },
        checkpoint: async publish => { calls.push('checkpoint'); await publish(); },
        handoff: async publish => { calls.push('close-writer'); await publish(); return {released:true}; },
        status: () => ({writable:true}),
    };
    // Exercise production tick/handoff; replace only the external lease writer and Hub effects.
    const auto = Object.assign(Object.create(NativeDailyAuto.prototype), {
        reader:db, local:'local', global:'global', writer, sync:{db}, phase:'writer', closing:false,
        mappedTarget:{}, target() {}, dirty:true, ttl:3000, lastRenew:-Infinity, lastCheckpoint:0,
        cfg:{checkpointMs:0}, hooks:{detach:async () => { calls.push('detach'); }},
        publish:async () => { calls.push('publish'); auto.revision=2; },
    });

    await auto.tick();
    assert.deepEqual(calls,['renew'],'open Capture must not attempt a periodic checkpoint');
    assert.equal(auto.dirty,true,'the skipped checkpoint is still due after Finish');
    await assert.rejects(auto.handoff(),{code:'OPEN_CAPTURE'});
    assert.equal(auto.closing,false);
    assert.equal(auto.phase,'writer');
    assert.equal(auto.writer,writer);
    assert.deepEqual(calls,['renew']);
    assert.equal(db.prepare("SELECT value FROM sync_meta WHERE key='auto_lease_request'").pluck().get(),'fixture');

    db.prepare("UPDATE captures SET status='finished' WHERE project_id=?").run('local');
    await auto.tick(); // The other project's open Capture must not block this one.
    assert.equal(auto.dirty,false);
    assert.deepEqual(calls,['renew','checkpoint','publish']);
    assert.equal((await auto.handoff()).released,true);
    assert.deepEqual(calls,['renew','checkpoint','publish','detach','close-writer','publish']);
    assert.equal(auto.phase,'released');
});
