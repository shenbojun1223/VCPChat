// schema/server-connection — "服务器连接" 分区（M1）。
// 两张可折叠卡片（VCP 连接 / 网络笔记）；网络笔记的路径容器是运行时
// 动态追加子行的复合键，由分区 collect 钩子收集（M5-a）。
import { section, card, text, number, switchField, button, custom } from './kernel.js';

// 网络笔记路径容器：子行由 typed-field-owners 动态追加，渲染器只出壳。
function buildNetworkNotesContainer(doc) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row vcp-settings-row-stacked';
    const container = doc.createElement('div');
    container.id = 'networkNotesPathsContainer';
    container.setAttribute('data-vcp-style', '5');
    row.append(container);
    return row;
}

function buildDesktopSyncStatus(doc) {
    const status = doc.createElement('small');
    status.id = 'desktopSyncStatus';
    status.className = 'vcp-settings-row';
    status.textContent = '尚未同步';
    return status;
}

export const serverConnectionSection = section('server-connection', '服务器连接', [
    card('vcpConnection', {
        cardKey: 'vcp-connection',
        title: 'VCP 连接',
        description: '连接 VCP 主服务与 WebSocket 的地址和鉴权。',
        fields: [
            text('vcpServerUrl', {
                inputType: 'url',
                label: 'VCP 服务器根地址',
                placeholder: '例如 http://localhost:5890（不填 /v1）',
                required: true,
                stacked: true,
                hintStyle: null,
                save: {
                    trim: true,
                    transform: (value, scope) => scope.settingsManager.completeVcpUrl(value),
                },
            }),
            text('vcpApiKey', { inputType: 'password', label: 'VCP API Key', stacked: true }),
            text('vcpToolKey', { inputType: 'password', label: 'VcpToolKey（HumanTool）', stacked: true, save: { trim: true } }),
            text('vcpToolUrl', { inputType: 'url', label: 'HumanTool 独立地址（可选）', placeholder: '留空使用主端口 + 2', stacked: true, save: { trim: true } }),
            text('vcpLogUrl', { inputType: 'url', label: 'VCP WebSocket服务器 URL', stacked: true, save: { trim: true } }),
            text('fileKey', {
                inputType: 'password',
                label: 'VCP文件/图床密码',
                placeholder: '用于拼接表情包图片地址',
                stacked: true,
                hint: '用于访问VCP返回的文件/图片地址，将拼接为 [`/pw=密码/images或files/分类/文件名`]。',
                save: { falsy: '' },
            }),
            text('vcpLogKey', { inputType: 'password', label: 'VCP WebSocket鉴权 Key', stacked: true, save: { trim: true } }),
        ],
    }),
    card('networkNotes', {
        cardKey: 'network-notes',
        title: '网络笔记',
        description: '供内置「便签 / 笔记」应用挂载外部局域网共享或本地 Markdown / TXT 笔记文件夹（可添加多个路径）。',
        fields: [
            custom('networkNotesPathsContainer', buildNetworkNotesContainer),
            button('addNetworkPathBtn', {
                label: '添加路径',
                className: 'sidebar-button small-button vcp-settings-card-add-row',
                rowStyle: 6,
            }),
        ],
    }),
    card('desktopSync', {
        cardKey: 'desktop-sync',
        title: '多端数据同步',
        description: '通过 VCPToolBox 同步助手、群组、话题、聊天记录、头像和附件；API 密钥与本机路径不会上传。',
        fields: [
            switchField('desktopSyncEnabled', {
                label: '启用 VCPToolBox 中心同步',
                save: { valuePath: 'DesktopSyncEnabled' },
            }),
            text('desktopSyncHttpUrl', {
                inputType: 'url',
                label: '同步 HTTP URL',
                placeholder: 'https://your-vcp-server.example.com',
                stacked: true,
                hint: '填 VCPToolBox 基础地址即可，客户端会自动补全 /api/mobile-sync。',
                save: { valuePath: 'DesktopSyncHttpUrl', trim: true, falsy: '' },
            }),
            text('desktopSyncWsUrl', {
                inputType: 'url',
                label: '同步 WebSocket URL',
                placeholder: 'wss://your-vcp-server.example.com/ws-sync',
                stacked: true,
                save: { valuePath: 'DesktopSyncWsUrl', trim: true, falsy: '' },
            }),
            text('desktopSyncToken', {
                inputType: 'password',
                label: '同步 Token',
                stacked: true,
                save: { valuePath: 'DesktopSyncToken', falsy: '' },
            }),
            number('desktopSyncIntervalSeconds', {
                label: '自动同步间隔（秒）',
                min: 30,
                defaultValue: 60,
                hint: '最短间隔为 30 秒。',
                save: { valuePath: 'DesktopSyncIntervalSeconds', parse: 'int', fallback: 60, transform: value => Math.max(30, value) },
            }),
            button('desktopSyncNowBtn', {
                label: '立即同步',
                className: 'sidebar-button small-button',
            }),
            custom('desktopSyncStatus', buildDesktopSyncStatus),
        ],
    }),
], {
    // 网络笔记路径是动态子行的复合键：逐行 trim、过滤空行。
    collect(scope) {
        const container = scope.doc?.getElementById('networkNotesPathsContainer');
        const paths = container
            ? Array.from(container.querySelectorAll('input[name="networkNotesPath"]'))
                .map(input => input.value.trim())
                .filter(path => path)
            : [];
        return { networkNotesPaths: paths };
    },
});
