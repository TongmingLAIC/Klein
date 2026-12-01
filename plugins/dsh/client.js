/**
 * dsh-host-klein browser half — shows pairing token + guides user to connect
 * the Chrome extension. The actual workflow UI is in the extension's side panel.
 * @module dsh-host-klein/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-host-klein',
  meta() {
    return {
      stylesheets: {
        'panel.css': {
          text: () => `
.kp { display:flex; flex-direction:column; height:100%; min-height:0; font:13px/1.5 -apple-system,sans-serif; color:var(--dsw-fg,#1a1a2e); background:var(--dsw-bg,#fafbfc); }
.kp-status { display:flex; align-items:center; gap:8px; padding:10px 14px; border-bottom:1px solid rgba(0,0,0,.06); flex:none; }
.kp-icon { width:32px; height:32px; border-radius:8px; display:flex; align-items:center; justify-content:center; font-size:16px; flex:none; background:#e3f2fd; }
.kp-title { font-size:14px; font-weight:600; }
.kp-badge { font-size:11px; padding:2px 10px; border-radius:999px; font-weight:500; background:#e3f2fd; color:#1565c0; }
.kp-spacer { flex:1; }
.kp-body { flex:1; overflow:auto; padding:16px 14px; display:flex; flex-direction:column; gap:10px; }
.kp-card { border:1px solid rgba(0,0,0,.08); border-radius:10px; padding:14px 16px; background:#fff; }
.kp-card-title { font-size:12px; font-weight:600; margin-bottom:8px; display:flex; align-items:center; gap:6px; }
.kp-token { font:600 15px 'SF Mono','Fira Code',monospace; padding:10px 14px; background:#f0f7ff; border:1.5px solid #90caf9; border-radius:8px; color:#1565c0; text-align:center; letter-spacing:.5px; cursor:pointer; user-select:all; }
.kp-token:hover { background:#e3f2fd; }
.kp-guide { border:1px solid #e3f2fd; border-radius:10px; padding:14px 16px; background:#fafcff; }
.kp-guide-title { font-size:12px; font-weight:600; color:#1565c0; margin-bottom:8px; }
.kp-guide-step { display:flex; gap:8px; align-items:flex-start; font-size:13px; margin-bottom:6px; line-height:1.6; }
.kp-guide-num { width:20px; height:20px; border-radius:50%; background:#1976d2; color:#fff; font-size:11px; font-weight:600; display:flex; align-items:center; justify-content:center; flex:none; margin-top:1px; }
.kp-idle { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:20px 16px; }
.kp-idle-icon { font-size:56px; margin-bottom:12px; opacity:.3; }
.kp-idle-hint { font-size:14px; color:var(--dsw-fg-muted,#757575); text-align:center; max-width:300px; line-height:1.7; }
.kp-idle-hint b { color:var(--dsw-fg,#333); }
.kp-idle-list { margin-top:16px; width:100%; max-width:320px; }
.kp-idle-item { display:flex; gap:8px; padding:8px 12px; border:1px solid rgba(0,0,0,.06); border-radius:8px; margin-bottom:6px; background:#fff; }
.kp-idle-item-id { font-size:11px; font-weight:600; color:#1976d2; flex:none; }
.kp-idle-item-desc { font-size:11px; color:var(--dsw-fg-muted,#757575); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
`
        }
      }
    }
  },
  factory(require) {
    const React = require('react')
    const NS = 'klein'
    const ID = 'dsh-host-klein'

    function KleinPanel(props) {
      const [info, setInfo] = React.useState(null)
      const [copied, setCopied] = React.useState(false)
      const runtime = info?.runtime
      const isActive = runtime?.active

      React.useEffect(() => {
        let stopped = false
        const poll = () => { fetch('/klein/info', { signal: AbortSignal.timeout(2500) }).then(r => r.json()).then(d => { if (!stopped) setInfo(d) }).catch(() => {}) }
        poll()
        const timer = setInterval(poll, 2000)
        return () => { stopped = true; clearInterval(timer) }
      }, [])

      const copyToken = () => {
        if (runtime?.pairingToken) {
          navigator.clipboard.writeText(runtime.pairingToken).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
          }).catch(() => {})
        }
      }

      if (!info) return React.createElement('div', { className: 'kp' }, React.createElement('div', { className: 'kp-idle' }, '正在连接…'))

      if (!isActive) return React.createElement('div', { className: 'kp' },
        React.createElement('div', { className: 'kp-idle' },
          React.createElement('div', { className: 'kp-idle-icon' }, '⚡'),
          React.createElement('div', { className: 'kp-idle-hint' }, '没有运行中的工作流。在聊天里说 ', React.createElement('b', null, '「用工作流帮我提交一条申请」'), ' 即可启动。'),
          (info.bundles ?? []).length > 0 && React.createElement('div', { className: 'kp-idle-list' },
            info.bundles.map(b => React.createElement('div', { key: b.id, className: 'kp-idle-item' },
              React.createElement('span', { className: 'kp-idle-item-id' }, b.id),
              React.createElement('span', { className: 'kp-idle-item-desc' }, b.description)
            ))
          )
        )
      )

      return React.createElement('div', { className: 'kp' },
        React.createElement('div', { className: 'kp-status' },
          React.createElement('div', { className: 'kp-icon' }, '🔗'),
          React.createElement('div', { className: 'kp-title' }, runtime.bundleId),
          React.createElement('span', { className: 'kp-spacer' }),
          React.createElement('span', { className: 'kp-badge' }, '等待扩展连接')
        ),
        React.createElement('div', { className: 'kp-body' },
          React.createElement('div', { className: 'kp-card' },
            React.createElement('div', { className: 'kp-card-title' }, '🔑 配对码（点击复制）'),
            React.createElement('div', { className: 'kp-token', onClick: copyToken },
              runtime.pairingToken ? runtime.pairingToken.slice(0, 16) + '…' : '正在生成…'
            ),
            copied && React.createElement('div', { style: { fontSize: 11, color: '#2e7d32', marginTop: 4 } }, '✓ 已复制到剪贴板')
          ),
          React.createElement('div', { className: 'kp-guide' },
            React.createElement('div', { className: 'kp-guide-title' }, '📋 连接步骤'),
            React.createElement('div', { className: 'kp-guide-step' },
              React.createElement('span', { className: 'kp-guide-num' }, 1),
              React.createElement('span', null, '在 Chrome 中打开目标网站并登录（', React.createElement('code', null, info.targetUrl), '）')
            ),
            React.createElement('div', { className: 'kp-guide-step' },
              React.createElement('span', { className: 'kp-guide-num' }, 2),
              React.createElement('span', null, '点击 Chrome 工具栏的 Klein 图标打开侧栏面板')
            ),
            React.createElement('div', { className: 'kp-guide-step' },
              React.createElement('span', { className: 'kp-guide-num' }, 3),
              React.createElement('span', null, '选中已登录的标签页，粘贴配对码，点「连接」')
            ),
            React.createElement('div', { className: 'kp-guide-step' },
              React.createElement('span', { className: 'kp-guide-num' }, 4),
              React.createElement('span', null, '在侧栏面板中开始执行工作流')
            )
          )
        )
      )
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh: { title: '工作流' }, en: { title: 'Workflow' } }))
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID, kind: 'klein', multiple: false, priority: 'builtin', title: () => t('title'),
          guide: [{ id: 'open', order: 40, title: () => t('title'), description: () => '在聊天里说一句话，启动站点的工作流' }]
        }))
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: ID, locale: NS }, KleinPanel)), 'klein: panel')
      }
    }
  }
})
