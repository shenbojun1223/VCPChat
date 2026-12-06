'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');

let tmp, workspace, dbPath, db;
test.before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-legacy-confirm-'));
    workspace = path.join(tmp, 'ws');
    fs.mkdirSync(workspace);
    dbPath = path.join(tmp, 'legacy.db');
    const workspaceService = {
        list: () => [{ id: 'ws1', alias: 'demo', path: workspace, enabled: true, status: 'ready' }],
        getActiveWorkspaceId: () => 'ws1',
    };
    // No PROJECTFORGE_NATIVE_DB_PATH: select the legacy service with an isolated store.
    await forge.initialize({ dbPath, services: { workspaceService }, logger: { log() {}, warn() {}, error() {} } });
});
test.after(async () => {
    db?.close();
    await forge.cleanup();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const block = 'BEGIN\nmiddle\nEND\n';
const src = `before\n${block}after\n`;
const target = 'BEGIN\n...\nEND';
const text = r => r.content.filter(p => p.type === 'text').map(p => p.text).join('\n');

async function fixture(t, name, source, dest = null) {
    const made = await forge.processToolCall({ command: 'CreateProject', name, dir: name });
    const projectId = made.details.project.id;
    db ??= new Database(dbPath, { readonly: true, fileMustExist: true });
    const root = path.join(workspace, name);
    const read = file => fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file)) : null;
    fs.writeFileSync(path.join(root, 'src.txt'), source);
    if (dest !== null) fs.writeFileSync(path.join(root, 'dst.txt'), dest);
    const counts = db.prepare(`SELECT
        (SELECT count(*) FROM batches WHERE project_id = ?) AS batches,
        (SELECT count(*) FROM nodes WHERE project_id = ?) AS nodes`);
    function check(phase, sourceBytes, destBytes, batches, nodes) {
        const s = read('src.txt'), d = read('dst.txt');
        const history = counts.get(projectId, projectId);
        t.diagnostic(JSON.stringify({ name, phase, src: s && sha(s), dst: d && sha(d),
            srcBase64: s?.toString('base64') ?? null, dstBase64: d?.toString('base64') ?? null, ...history }));
        assert.deepEqual(s, Buffer.from(sourceBytes), `${phase}: source bytes`);
        assert.deepEqual(d, destBytes === null ? null : Buffer.from(destBytes), `${phase}: destination bytes`);
        assert.deepEqual(history, { batches, nodes }, `${phase}: history`);
    }
    check('initial', source, dest, 0, 0);
    return { check, call: args => forge.processToolCall({ projectId, reason: 'test confirmation', ...args }) };
}

for (const command of ['EditCode', 'MoveCode', 'CopyCode']) {
    test(`${command}: a single inferred span requires a pick`, async t => {
        const edit = command === 'EditCode', move = command === 'MoveCode';
        const dest = command === 'CopyCode' ? 'keep\n' : null;
        const { check, call } = await fixture(t, command, src, dest);
        const args = edit
            ? { command, path: 'src.txt', target, replace: 'changed' }
            : { command, from: 'src.txt', to: 'dst.txt', after: 'end', target };
        let ticketId;
        for (const hint of [{}, { line: '2' }]) {
            const r = await call({ ...args, ...hint });
            check(hint.line ? 'line-only' : 'unselected', src, dest, 0, 0);
            assert.equal(r.details.status, 'ambiguous', text(r));
            assert.deepEqual([...text(r).matchAll(/#### 候选 (\d+) · L(\d+)-(\d+)/g)].map(m => m.slice(1)), [['1', '2', '4']]);
            if (edit) {
                ticketId = r.details.ticketId;
                assert.ok(ticketId);
            } else {
                const next = text(r).split('\n').find(line => line.startsWith('- 下一步：'));
                assert.ok(next?.includes(`重发 ${command}`), text(r));
                assert.match(next, /pick=候选序号/);
                assert.doesNotMatch(next, /或\s*line|line\s*=/);
                assert.equal(r.details.ticketId, undefined);
            }
        }
        const selected = await call(edit ? { command: 'ResolveEdit', ticketId, pick: '1' } : { ...args, pick: '1' });
        assert.equal(selected.details.status, 'ok', text(selected));
        check('selected', edit ? 'before\nchanged\nafter\n' : move ? 'before\nafter\n' : src,
            edit ? null : (dest || '') + block, 1, move ? 2 : 1);
    });
}

test('a complete literal wins even when another span could be inferred', async t => {
    const stub = 'def f():\n    ...\n    return';
    const other = 'def f():\n    work()\n    return\n';
    const { call, check } = await fixture(t, 'literal', `${stub}\n${other}`);
    const r = await call({ command: 'EditCode', path: 'src.txt', target: stub, replace: 'done' });
    assert.equal(r.details.status, 'ok', text(r));
    check('literal', `done\n${other}`, null, 1, 1);
});

test('repeated literals and multiple inferred spans never default to the first', async t => {
    const source = block.repeat(2);
    const { call, check } = await fixture(t, 'multiple', source);
    for (const spec of [{ target: 'middle' }, { target }, { target, line: '5' }]) {
        const r = await call({ command: 'EditCode', path: 'src.txt', replace: 'changed', ...spec });
        assert.equal(r.details.status, 'ambiguous', text(r));
        assert.match(text(r), /#### 候选 2 · L/);
        check(spec.line ? 'multiple-line-only' : spec.target, source, null, 0, 0);
    }
});
test('ResolveEdit reissues candidates from the changed file before allowing a write', async t => {
    const name = 'reissue', dest = 'unchanged destination\n';
    const { call, check } = await fixture(t, name, src, dest);
    function verifyTicket(r, command, ranges) {
        const { status, ticketId, ambiguities } = r.details;
        assert.equal(r.details.command, command);
        assert.equal(status, 'ambiguous', text(r));
        assert.ok(ticketId);
        t.diagnostic(JSON.stringify({ command, ticketId, ambiguities }));
        assert.equal(ambiguities.length, 1);
        const [a] = ambiguities;
        assert.equal(a.step, 1);
        assert.equal(a.total, ranges.length);
        assert.equal(Object.hasOwn(a, 'signature'), false);
        assert.deepEqual(a.candidates.map(c => [c.index, c.startLine, c.endLine]), ranges);
        return ticketId;
    }
    const first = await call({ command: 'EditCode', path: 'src.txt', target, replace: 'changed' });
    const oldId = verifyTicket(first, 'EditCode', [[1, 2, 4]]);
    check('first-ticket', src, dest, 0, 0);

    const prefix = `header\n${src}`;
    const updated = `${prefix}${block}tail\n`;
    fs.writeFileSync(path.join(workspace, name, 'src.txt'), updated);
    check('fixture-change', updated, dest, 0, 0);
    const reissued = await call({ command: 'ResolveEdit', ticketId: oldId, pick: '1' });
    const newId = verifyTicket(reissued, 'ResolveEdit', [[1, 3, 5], [2, 7, 9]]);
    assert.notEqual(newId, oldId);
    check('reissued-no-write', updated, dest, 0, 0);

    const selected = await call({ command: 'ResolveEdit', ticketId: newId, pick: '2' });
    assert.equal(selected.details.status, 'ok', text(selected));
    check('selected-latest-second', `${prefix}changed\ntail\n`, dest, 1, 1);
});
const newBody = 'function a() {}';
const sentinel = 'destination stays unchanged\n';
for (const [name, fields, replacement] of [
    ['content', { content: newBody }, newBody],
    ['replace', { replace: newBody }, newBody],
    ['equal', { content: newBody, replace: newBody }, newBody],
    ['empty', { content: '' }, ''],
    ['omitted', {}, ''],
    ['coerced', { content: 0, replace: '0' }, '0'],
    ['null-empty', { content: null, replace: '' }, ''],
]) {
    test(`target aliases: ${name} writes exact bytes for literal and confirmed ranges`, async t => {
        const original = 'function a() {\n  if (x) {\n    y();\n  }\n  return 1;\n}';
        const tail = 'function b() {}\n';
        const source = `${original}\n${tail}`;
        for (const confirmed of [false, true]) {
            // A literal match ends at '}', whereas an inferred whole-line span includes its newline.
            const expected = confirmed && replacement === '' ? tail : `${replacement}\n${tail}`;
            const { call, check } = await fixture(t, `${name}-${confirmed ? 'ticket' : 'literal'}`, source, sentinel);
            let r = await call({ command: 'EditCode', path: 'src.txt',
                target: confirmed ? 'function a() {\n...\n}' : original, ...fields });
            if (confirmed) {
                check('ticket-before-pick', source, sentinel, 0, 0);
                assert.equal(r.details.status, 'ambiguous', text(r));
                assert.ok(r.details.ticketId);
                assert.deepEqual(r.details.ambiguities[0].candidates.map(c => [c.index, c.startLine, c.endLine]), [[1, 1, 6]]);
                r = await call({ command: 'ResolveEdit', ticketId: r.details.ticketId, pick: '1' });
            }
            assert.equal(r.details.status, 'ok', text(r));
            check('committed', expected, sentinel, 1, 1);
        }
    });
}

test('numbered target steps keep their own replacement through confirmation', async t => {
    const { call, check } = await fixture(t, 'numbered-aliases', src, sentinel);
    const r = await call({ command: 'EditCode', path: 'src.txt',
        target1: 'before', replace1: 'header', target2: target, content2: 'body' });
    assert.equal(r.details.status, 'ambiguous', text(r));
    assert.deepEqual(r.details.ambiguities.map(a => a.step), [2]);
    assert.ok(r.details.ticketId);
    check('ticket-before-pick', src, sentinel, 0, 0);
    const picked = await call({ command: 'ResolveEdit', ticketId: r.details.ticketId, pick: '1' });
    assert.equal(picked.details.status, 'ok', text(picked));
    check('committed', 'header\nbody\nafter\n', sentinel, 1, 1);
});

test('conflicting target aliases reject before a write or a confirmation ticket', async t => {
    const { call, check } = await fixture(t, 'alias-conflicts', src, sentinel);
    for (const spec of [
        { target: 'middle', content: 'left', replace: 'right' },
        { target, content: '', replace: 'right' },
        { target1: 'before', content1: 'header', target2: target, content2: 'right', replace2: '' },
        { target, content: null, replace: 'right' },
    ]) {
        await assert.rejects(call({ command: 'EditCode', path: 'src.txt', ...spec }), /content.*replace/);
        check('rejected-no-ticket', src, sentinel, 0, 0);
    }
});
// The fixture changes files directly; the service is invoked only against this temporary legacy store.
function overwriteFixture(name, bytes) {
    fs.writeFileSync(path.join(workspace, name, 'src.txt'), bytes);
}
function expectTicket(t, reply, command, ranges) {
    const { status, ticketId, ambiguities } = reply.details;
    assert.equal(status, 'ambiguous', text(reply));
    assert.equal(reply.details.command, command);
    assert.ok(ticketId);
    const actual = ambiguities.map(a => [a.step, a.total, a.candidates.map(c => [c.index, c.startLine, c.endLine])]);
    t.diagnostic(JSON.stringify({ command, ticketId, ranges: actual }));
    assert.deepEqual(actual, ranges);
    return ticketId;
}
const resolve = (call, ticketId, pick = '1') => call({ command: 'ResolveEdit', ticketId, pick });
const edit = (call, spec) => call({ command: 'EditCode', path: 'src.txt', ...spec });

for (const [name, middle, last] of [['longer-span', 'middle\nextra', 5], ['same-coordinates', 'edited', 4]]) {
    test(`stale inferred ticket: ${name}`, async t => {
        const { call, check } = await fixture(t, name, src, sentinel);
        const old = expectTicket(t, await edit(call, { target, content: 'changed' }), 'EditCode', [[1, 1, [[1, 2, 4]]]]);
        const updated = src.replace('middle', middle);
        overwriteFixture(name, updated);
        check('externally-changed', updated, sentinel, 0, 0);
        const fresh = expectTicket(t, await resolve(call, old), 'ResolveEdit', [[1, 1, [[1, 2, last]]]]);
        assert.notEqual(fresh, old);
        check('reissued', updated, sentinel, 0, 0);
        await assert.rejects(resolve(call, old), /不存在或已过期/);
        check('old-retired', updated, sentinel, 0, 0);
        const committed = await resolve(call, fresh);
        assert.equal(committed.details.status, 'ok', text(committed));
        check('confirmed-new-range', 'before\nchanged\nafter\n', sentinel, 1, 1);
    });
}

for (const [name, body] of [['candidate-gone', 'missing anchors\n'], ['unique-literal', target + '\n']]) {
    test(`retire whole ticket when an inferred step cannot be reselected: ${name}`, async t => {
        const suffix = 'keep\nkeep\n';
        const { call, check } = await fixture(t, name, src + suffix, sentinel);
        const r = await edit(call, { mode: 'bestEffort', target1: target, replace1: 'changed', target2: 'keep', content2: 'X' });
        const old = expectTicket(t, r, 'EditCode', [[1, 1, [[1, 2, 4]]], [2, 2, [[1, 6, 6], [2, 7, 7]]]]);
        const updated = 'before\n' + body + 'after\n' + suffix;
        overwriteFixture(name, updated);
        check('externally-changed', updated, sentinel, 0, 0);
        await assert.rejects(resolve(call, old, '1:1;2:2'), /ReadCode.*重新提交 EditCode/);
        check('no-partial-ticket-or-write', updated, sentinel, 0, 0);
        await assert.rejects(resolve(call, old, '1:1;2:2'), /不存在或已过期/);
        check('old-retired', updated, sentinel, 0, 0);
    });
}

test('an inferred step picked in EditCode must appear on the fresh mixed ticket', async t => {
    const name = 'preselected', suffix = 'keep\nkeep\n';
    const { call, check } = await fixture(t, name, src + suffix, sentinel);
    const old = expectTicket(t, await edit(call, { target1: target, replace1: 'body', pick1: '1', target2: 'keep', replace2: 'X' }),
        'EditCode', [[2, 2, [[1, 6, 6], [2, 7, 7]]]]);
    const updated = src.replace('middle', 'edited') + suffix;
    overwriteFixture(name, updated);
    const fresh = expectTicket(t, await resolve(call, old, '2'), 'ResolveEdit',
        [[1, 1, [[1, 2, 4]]], [2, 2, [[1, 6, 6], [2, 7, 7]]]]);
    assert.notEqual(fresh, old);
    check('both-choices-required', updated, sentinel, 0, 0);
    const result = await resolve(call, fresh, '1:1;2:2');
    assert.equal(result.details.status, 'ok', text(result));
    check('both-confirmed', 'before\nbody\nafter\nkeep\nX\n', sentinel, 1, 1);
});

for (const inferred of [false, true]) {
    test(`a ticket for literal dots uses the current match type: inferred=${inferred}`, async t => {
        const name = `literal-dots-${inferred}`;
        const original = (target + '\n').repeat(2);
        const { call, check } = await fixture(t, name, original, sentinel);
        const ranges = [[1, 2, [[1, 1, 3], [2, 4, 6]]]];
        const old = expectTicket(t, await edit(call, { target, replace: 'X' }), 'EditCode', ranges);
        const currentBlock = inferred ? block : target + '\n';
        const updated = currentBlock.repeat(2) + 'tail\n';
        overwriteFixture(name, updated);
        let result = await resolve(call, old, '2');
        if (inferred) {
            const fresh = expectTicket(t, result, 'ResolveEdit', ranges);
            assert.notEqual(fresh, old);
            check('now-inferred-reissue', updated, sentinel, 0, 0);
            result = await resolve(call, fresh, '2');
        }
        assert.equal(result.details.status, 'ok', text(result));
        check('confirmed', currentBlock + 'X\ntail\n', sentinel, 1, 1);
    });
}

test('tracked file: retiring a stale inferred ticket adds no external history node', async t => {
    const name = 'tracked-no-write';
    const { call, check } = await fixture(t, name, src, sentinel);
    const seed = await edit(call, { target: 'before', replace: 'tracked' });
    assert.equal(seed.details.status, 'ok', text(seed));
    const tracked = src.replace('before', 'tracked');
    check('registered', tracked, sentinel, 1, 1);
    const old = expectTicket(t, await edit(call, { target, replace: 'X' }), 'EditCode', [[1, 1, [[1, 2, 4]]]]);
    const updated = tracked.replace('middle', 'edited');
    overwriteFixture(name, updated);
    const results = await Promise.allSettled([resolve(call, old), resolve(call, old)]);
    const replies = results.filter(r => r.status === 'fulfilled'), errors = results.filter(r => r.status === 'rejected');
    assert.equal(replies.length, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0].reason.message, /不存在或已过期/);
    const fresh = expectTicket(t, replies[0].value, 'ResolveEdit', [[1, 1, [[1, 2, 4]]]]);
    assert.notEqual(fresh, old);
    check('one-reissue-zero-new-history', updated, sentinel, 1, 1);
});