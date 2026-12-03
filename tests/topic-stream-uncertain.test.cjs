'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../modules/renderer/mainChatSurfaceAdapter.js'), 'utf8');
const begin = source.indexOf('function createStreamCapabilities(');
const end = source.indexOf('/** Main-window composition owner.', begin);
assert.ok(begin >= 0 && end > begin);
const loadCapabilities = vm.runInNewContext(
    `${source.slice(begin, end)}; createStreamCapabilities`,
    { console, isSideChatChildTopicId: () => false },
);
// 上游 5b9789a4 也修了同一个缺参 bug，但它的默认桩只有空 retain()，无法观测
// persistTerminal 的失败路径是否真的把未保存回复交给了 recovery。保留上游默认桩供
// 不关心该契约的用例使用，同时允许显式注入带记录的 stub——否则第三实参会被静默吞掉。
const createCapabilities = (root, services, recovery = { retain() {} }) => loadCapabilities(root, services, recovery);

// 适配器的第三个形参由 mainChatSurfaceAdapter.js:226 的 createUnsavedReplyRecovery 注入。
// persistTerminal 的 catch 分支先调用 recovery.retain 交出未保存回复，再上报待核实；
// renderError 用 recovery.has 判断是否已被接管。缺这个实参会让 catch 路径直接抛 TypeError。
function createRecoveryStub() {
    const retained = [];
    return {
        retained,
        retain(projected, error) { retained.push({ projected, error }); },
        has: () => false,
    };
}

for (const mode of ['saved', 'failed', 'journal-rejected', 'journal-threw', 'no-token']) {
    test(`stream terminal uncertainty uses actual adapter capability: ${mode}`, async () => {
        const failure = new Error('controlled terminal save failure');
        const calls = [];
        const reports = [];
        const result = { persisted: true };
        const api = {
            async topicAdmissionUncertain(scope, token, error) {
                calls.push({ scope, token, error });
                if (mode === 'journal-threw') throw new Error('journal offline');
                return mode === 'journal-rejected'
                    ? { success: false, code: 'STALE_LEASE' }
                    : { success: true, retained: true };
            },
            async topicAdmissionRelease() { assert.fail('failed persistence must not release ownership'); },
        };
        const root = { ownerDocument: { defaultView: { chatAPI: api } } };
        const recovery = createRecoveryStub();
        const capabilities = createCapabilities(root, {
            streamProjection: {},
            historyPersistence: {
                async commit() {
                    if (mode !== 'saved') throw failure;
                    return result;
                },
            },
            messageRenderer: {},
            getSelection() {},
            getTopicId() {},
            reportError(...args) { reports.push(args); },
        }, recovery);
        const projected = { context: {
            agentId: 'a', topicId: 't',
            ...(mode === 'no-token' ? {} : { admissionToken: 'lease' }),
        } };
        if (mode === 'saved') {
            assert.equal(await capabilities.persistTerminal(projected), result);
        } else {
            await assert.rejects(capabilities.persistTerminal(projected), error => error === failure);
        }
        assert.equal(calls.length, ['saved', 'no-token'].includes(mode) ? 0 : 1);
        if (calls.length) {
            assert.equal(calls[0].scope.itemId, 'a');
            assert.equal(calls[0].scope.topicId, 't');
            assert.equal(calls[0].token, 'lease');
            assert.equal(calls[0].error, failure.message);
        }
        assert.equal(reports.length, mode.startsWith('journal-') ? 1 : 0);
        // 持久化失败必须先把未保存回复交给 recovery 保留，再上报待核实。
        assert.equal(recovery.retained.length, mode === 'saved' ? 0 : 1);
        if (recovery.retained.length) {
            assert.equal(recovery.retained[0].projected, projected);
            assert.equal(recovery.retained[0].error, failure);
        }
    });
}
for (const fails of [false, true]) {
    test(`adapter delegates saved relay without ordinary release or duplicate continuation; fails=${fails}`, async () => {
        const calls = [];
        const context = { agentId: 'a', topicId: 't', admissionToken: 'old' };
        const capabilities = createCapabilities({
            ownerDocument: { defaultView: { chatAPI: {
                topicAdmissionRelease: async () => assert.fail('relay must retain ownership until central handover'),
            } } },
        }, {
            streamProjection: {}, historyPersistence: {}, messageRenderer: {},
            getSelection: () => ({ id: 'a' }), getTopicId: () => 't',
            flowlockManager: { handleFinalizedMessage: () => assert.fail('old stream must not restart heartbeat') },
            chatManager: {
                hasStreamAdmissionRelay: id => id === 'live',
                async finishStreamAdmissionRelay(value) {
                    calls.push(value.messageId);
                    assert.equal(value.context, context);
                    if (fails) throw new Error('relay failed');
                },
                finishStreamContextCompaction: () => assert.fail('must not run second compression continuation'),
                attemptTopicSummarizationIfNeeded: () => assert.fail('relay owns post-commit sequencing'),
            },
        }, createRecoveryStub());
        const operation = capabilities.afterPersist({
            terminal: { kind: 'cancelled', fullResponse: 'tools returned' },
            finalized: { context, content: 'tools returned' }, context, messageId: 'live',
        });
        if (fails) await assert.rejects(operation, /relay failed/);
        else await operation;
        assert.deepEqual(calls, ['live']);
    });
}
for (const phase of ['transport', 'projection', 'persistence']) {
    test(`actual stream adapter clears real admission after ${phase} failure and permits retry`, async () => {
        const { TopicMessageAdmission } = require('../modules/services/topicMessageAdmission');
        const scope = { itemType: 'agent', itemId: 'a', topicId: 't' };
        const service = new TopicMessageAdmission({
            store: { load: async () => [], save: async () => {} },
            validate: async () => {},
            commit: async () => assert.fail('failed round must not deliver staging'),
            logger: { warn() {} },
        });
        await service.initialize();
        try {
            await service.acquire(scope, 'old');
            await service.submit({ scope, message: { id: 'queued', role: 'user' }, triggerPolicy: 'reply' });
            const context = { agentId: 'a', topicId: 't', admissionToken: 'old' };
            let releases = 0;
            let relays = 0;
            const capabilities = createCapabilities({
                ownerDocument: { defaultView: { chatAPI: {
                    topicAdmissionUncertain: (...args) => service.reportUncertain(...args),
                    topicAdmissionRelease: async () => { releases++; return { success: true }; },
                } } },
            }, {
                streamProjection: {}, messageRenderer: {},
                historyPersistence: { commit: async () => { throw new Error('disk failed'); } },
                getSelection: () => null, getTopicId: () => 't',
                chatManager: {
                    hasStreamAdmissionRelay: () => true,
                    finishStreamAdmissionRelay: async () => { relays++; },
                },
            }, createRecoveryStub());
            if (phase === 'transport') {
                await capabilities.afterPersist({
                    terminal: { kind: 'failed', error: new Error('terminated') },
                    finalized: { context, content: 'partial' }, context, messageId: 'm',
                });
            } else if (phase === 'persistence') {
                await assert.rejects(capabilities.persistTerminal({ context }), /disk failed/);
            }
            await capabilities.onSettled({ event: { type: 'failed' }, context, messageId: 'm' });
            assert.deepEqual(service.snapshot(scope), []);
            assert.equal(service.leases.size, 0);
            assert.equal(releases, 0);
            assert.equal(relays, 0);
            assert.equal((await service.acquire(scope, 'new')).success, true);
            // A delayed settled callback must not revoke the retry.
            await capabilities.onSettled({ event: { type: 'failed' }, context, messageId: 'm' });
            assert.equal(service.leases.get(require('../modules/services/historyMutationQueue').conversationKey(scope)), 'new');
        } finally { await service.dispose(); }
    });
}