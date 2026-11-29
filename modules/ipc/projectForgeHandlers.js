// modules/ipc/projectForgeHandlers.js
// ProjectForge 施工图 GUI 的主进程桥：直接复用插件模块（与分布式服务器同进程、同一模块实例），
// 因此写锁、工作区白名单、快照库都与 CLI 端完全一致。
// GUI 只读；唯一的写操作是带署名的单文件回退。
'use strict';

const { ipcMain: defaultIpcMain, dialog, BrowserWindow } = require('electron');
// main.js 传入经 sidePaneIpcPolicy 包装过的 ipcMain（先查调用方窗口）；不传就用 Electron 的
let ipcMain = defaultIpcMain;
const path = require('path');
const fs = require('fs');

const PLUGIN_DIR = path.join(__dirname, '..', '..', 'VCPDistributedServer', 'Plugin', 'ProjectForge');
const CHANNELS = [
    'project-forge:list-projects',
    'project-forge:get-project',
    'project-forge:get-timeline',
    'project-forge:export-report',
    'project-forge:search-history',
    'project-forge:get-batch',
    'project-forge:get-node',
    'project-forge:get-remote-code',
    'project-forge:revert-file',
    'project-forge:delete-project',
    'project-forge:accept-project',
    'project-forge:get-blueprint',
];

// 工程变更推送的订阅主题：V工程窗口、主窗口的状态面板和侧栏有人在看时才订阅，推送只发给订阅了的窗口
const CHANGED_TOPIC = 'project-forge';

let workspaceServiceRef = null;
let subscriptionsRef = null;
let forgeModule = null;
let listeningEvents = false;

function setupEventListener() {
    if (listeningEvents) return;
    if (!forgeModule) forgeModule = require(path.join(PLUGIN_DIR, 'ProjectForgeService.js'));
    if (forgeModule?.events) {
        forgeModule.events.on('changed', payload => {
            subscriptionsRef?.publish(CHANGED_TOPIC, '', 'project-forge:changed', payload);
        });
        listeningEvents = true;
    }
}

function readPluginConfig() {
    try {
        const envPath = path.join(PLUGIN_DIR, 'config.env');
        return require('dotenv').parse(fs.readFileSync(envPath));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        console.warn('[ProjectForgeGUI] CONFIG_READ_FAILED');
        throw new Error('FORGE_CONFIG_READ_FAILED');
    }
}

function forge() {
    if (!forgeModule) forgeModule = require(path.join(PLUGIN_DIR, 'ProjectForgeService.js'));
    // 分布式服务器未启用时插件不会被初始化；此处按插件配置懒初始化。
    forgeModule.ensureRuntime({
        config: readPluginConfig(),
        services: { workspaceService: workspaceServiceRef },
        logger: console,
    });
    return forgeModule.gui;
}

function localProjectId(value) {
    const id = String(value || '');
    if (id.startsWith('remote:')) throw new Error('REMOTE_PROJECT_READ_ONLY');
    return id;
}

function wrap(fn) {
    return async (_event, ...args) => {
        try {
            return { success: true, data: await fn(...args) };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    };
}

/**
 * @param {object} [options]
 * @param {object} [options.workspaceService]
 * @param {object} [options.subscriptions] stateSubscriptions.js 的订阅表；第一个窗口订阅时才加载插件、挂上变更监听
 */
function initialize({ workspaceService = null, subscriptions = null, ipcMain: injectedIpcMain = null } = {}) {
    ipcMain = injectedIpcMain || defaultIpcMain;
    workspaceServiceRef = workspaceService;
    CHANNELS.forEach(channel => ipcMain.removeHandler(channel));
    if (subscriptions && subscriptions !== subscriptionsRef) {
        subscriptionsRef = subscriptions;
        subscriptions.declare(CHANGED_TOPIC, { onFirst: () => setupEventListener() });
    }

    ipcMain.handle('project-forge:list-projects', wrap((options = {}) => {
        const api = forge();
        return options?.includeCatalog === true
            ? api.listUnifiedProjects(options) : api.listProjects(options);
    }));
    ipcMain.handle('project-forge:get-project', wrap(projectId => {
        const id = String(projectId || '');
        const api = forge();
        return id.startsWith('remote:') ? api.getUnifiedProject(id) : api.getProject(id);
    }));
    ipcMain.handle('project-forge:get-timeline', wrap((projectId, options = {}) => {
        const id = localProjectId(projectId);
        return forge().getTimeline(id, options || {});
    }));
    ipcMain.handle('project-forge:export-report', async (event, projectId) => {
        try {
            const id = localProjectId(projectId);
            const report = await forge().exportReport(id);
            const options = {
                title: '导出工程履历报告',
                defaultPath: report.filename,
                filters: [{ name: 'Markdown', extensions: ['md'] }],
            };
            const owner = BrowserWindow.fromWebContents(event.sender);
            const result = owner
                ? await dialog.showSaveDialog(owner, options)
                : await dialog.showSaveDialog(options);
            if (result.canceled || !result.filePath) return { success: true, data: { canceled: true } };
            await fs.promises.writeFile(result.filePath, report.markdown, 'utf8');
            return { success: true, data: { canceled: false, filePath: result.filePath } };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    });
    ipcMain.handle('project-forge:search-history', wrap((filters = {}) => {
        localProjectId(filters?.projectId);
        return forge().searchHistory(filters || {});
    }));
    ipcMain.handle('project-forge:get-batch', wrap((projectId, batchId) => {
        const id = localProjectId(projectId);
        return forge().getBatchNodes(id, batchId);
    }));
    ipcMain.handle('project-forge:get-remote-code', wrap((projectId, options) => {
        if (typeof projectId !== 'string' || !/^remote:[0-9a-f]{64}$/.test(projectId)) {
            throw new Error('REMOTE_PROJECT_REQUIRED');
        }
        return forge().getRemoteCode(projectId, options);
    }));
    ipcMain.handle('project-forge:get-node', wrap((projectId, nodeId) => {
        const id = localProjectId(projectId);
        return forge().getNodeDetail(id, nodeId);
    }));
    ipcMain.handle('project-forge:revert-file', wrap((payload = {}) => {
        const p = payload && typeof payload === 'object' ? payload : {};
        const projectId = localProjectId(p.projectId);
        return forge().revertFileChange({
            projectId,
            nodeId: Number(p.nodeId),
            mode: p.mode === 'after' ? 'after' : 'before',
            signature: typeof p.signature === 'string' ? p.signature : '',
            reason: typeof p.reason === 'string' ? p.reason : '',
            dryRun: p.dryRun === true,
            force: p.force === true,
            ...(Object.prototype.hasOwnProperty.call(p, 'expectedHash') ? { expectedHash: p.expectedHash } : {}),
        });
    }));
    ipcMain.handle('project-forge:delete-project', wrap((projectId, signature) => {
        const id = localProjectId(projectId);
        return forge().deleteProject(id, signature);
    }));
    ipcMain.handle('project-forge:accept-project', wrap((projectId, signature) => {
        const id = localProjectId(projectId);
        return forge().acceptProject(id, signature);
    }));
    ipcMain.handle('project-forge:get-blueprint', wrap((projectId) => {
        const id = localProjectId(projectId).trim();
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('非法工程 ID。');
        const relPath = `VCPDistributedServer/Plugin/ProjectForge/blueprints/${id}.html`;
        return { exists: fs.existsSync(path.join(PLUGIN_DIR, 'blueprints', `${id}.html`)), relPath };
    }));
}

function startConfigured() {
    const config = readPluginConfig();
    if (!config.AUTORESUME_CONFIG_PATH && !config.CATALOG_CONFIG_PATH) return null;
    // Default remains lazy; read-only catalog does not activate auto-resume.
    forge();
    return config.CATALOG_CONFIG_PATH
        ? forgeModule.whenConfiguredReady() : forgeModule.whenAutoResumeReady();
}
async function shutdown() {
    if (forgeModule) await forgeModule.cleanup();
}
module.exports = { CHANGED_TOPIC, initialize, startConfigured, shutdown };
