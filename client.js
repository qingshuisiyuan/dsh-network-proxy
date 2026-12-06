window.__ModuleLoader__.load({
  id: '@local/dsh-network-proxy',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const NS = 'network-proxy'

    const en = {
      nav: 'Network proxy',
      title: 'Network proxy',
      description: 'Choose how Harness routes its outbound requests',
      off: "Don't use proxy",
      system: 'System',
      manual: 'Manual',
      currentSystem: 'Current system proxy:',
      exceptions: 'Bypass addresses:',
      proxyAddress: 'Proxy address',
      proxyPlaceholder: 'e.g. http://127.0.0.1:7890',
      bypass: 'Bypass list',
      bypassPlaceholder: 'Separate multiple addresses with commas',
      extraBypass: 'Extra bypass addresses',
      extraPlaceholder: 'Separate multiple addresses with commas, semicolons or new lines, e.g. a.com, b.com',
      saveBypass: 'Save bypass',
      extraHelp: 'Hostnames only; separate with commas, semicolons or new lines. Use .example.com or *.example.com to include subdomains. CIDR ranges and URL schemes are not supported. Loopback is always bypassed.',
      save: 'Save',
      test: 'Save & test',
      testing: 'Testing…',
      testOk: 'Proxy reachable',
      testFail: 'Proxy unreachable',
      restart: 'Changes are written to ~/.dsh/.env and take effect after DSH restarts. Exported proxy variables take precedence over that file.',
      scope: 'Bash, git, gh and HTTP MCP subprocesses inherit the proxy. Loopback, telemetry, model-written scripts and literal private URLs stay direct.',
      envOverride: 'Exported proxy variables override this card:',
      invalid: 'Use an http:// or https:// proxy address.',
      saved: 'Saved. Restart DSH to apply.',
      noSystem: 'No system proxy detected',
      error: 'Could not read proxy settings',
      missing: 'Proxy settings are not available in this profile',
      none: 'No proxy configured',
    }
    const zh = {
      nav: '网络代理',
      title: '网络代理',
      description: '为应用配置网络代理',
      off: '不使用代理',
      system: '系统',
      manual: '手动',
      currentSystem: '当前系统代理：',
      exceptions: '例外地址：',
      proxyAddress: '代理地址',
      proxyPlaceholder: '例如 http://127.0.0.1:7890',
      bypass: '代理例外',
      bypassPlaceholder: '多个地址用逗号分隔',
      extraBypass: '额外例外地址',
      extraPlaceholder: '多个地址用逗号、分号或换行分隔，例如 a.com, b.com',
      saveBypass: '保存例外',
      extraHelp: '只填主机名，可用逗号、分号或换行分隔；写 .example.com 或 *.example.com 匹配子域名。不支持 CIDR 网段和 http:// 前缀；本机地址始终直连。',
      save: '保存',
      test: '保存并测试',
      testing: '测试中…',
      testOk: '代理可达',
      testFail: '代理不可达',
      restart: '更改会写入 ~/.dsh/.env，重启 DSH 后生效；已导出的代理环境变量优先于该文件。',
      scope: 'bash、git、gh 和 HTTP MCP 子进程会继承代理；本机地址、遥测、模型编写的程序以及字面量私网地址保持直连。',
      envOverride: '已导出的代理变量会覆盖本卡片：',
      invalid: '代理地址需使用 http:// 或 https://。',
      saved: '已保存，重启 DSH 后生效。',
      noSystem: '未检测到系统代理',
      error: '无法读取代理设置',
      missing: '当前配置中没有代理设置',
      none: '未配置代理',
    }

    function Panel({ t, api }) {
      const [values, setValues] = useState({ mode: 'off' })
      const [draftProxy, setDraftProxy] = useState('')
      const [draftExceptions, setDraftExceptions] = useState('')
      const [draftExtra, setDraftExtra] = useState('')
      const [message, setMessage] = useState('')
      const [feedbackKind, setFeedbackKind] = useState('info')
      const [busy, setBusy] = useState(false)
      const revisionRef = useRef(undefined)
      const requestRef = useRef(undefined)
      const say = useCallback((text, kind = 'info') => {
        setMessage(text)
        setFeedbackKind(kind)
      }, [])

      const validProxy = (raw) => {
        const value = String(raw ?? '').trim()
        if (value === '') return true
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
        try {
          const parsed = new URL(withScheme)
          return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        } catch {
          return false
        }
      }

      const readView = useCallback(async () => {
        const response = await api.describe()
        if (!response.ok) throw new Error(response.error?.message ?? en.error)
        return response.value?.namespaces?.find(row => row.ns === NS)
      }, [])

      const refresh = useCallback(async () => {
        try {
          const view = await readView()
          if (view === undefined) { say(t('missing'), 'error'); return }
          revisionRef.current = view.revision
          const next = view.value ?? {}
          setValues(next)
          setDraftProxy(next.proxy ?? '')
          setDraftExceptions(next.exceptions ?? '')
          setDraftExtra(next.extraExceptions ?? '')
          if (next.testRequest !== undefined && next.testRequest !== '') requestRef.current = next.testRequest
        } catch (error) {
          say(error?.message ?? t('error'), 'error')
        }
      }, [readView, say, t])

      useEffect(() => { void refresh() }, [refresh])

      const mutate = useCallback(async (patch) => {
        const ops = Object.keys(patch).map(key => ({ op: 'set', path: [key], value: patch[key] }))
        const response = await api.mutate(NS, ops, revisionRef.current)
        if (!response.ok) {
          say(response.error?.message ?? t('error'), 'error')
          return false
        }
        revisionRef.current = response.value?.revision ?? revisionRef.current
        return true
      }, [api, say, t])

      const selectMode = useCallback(async (event) => {
        const mode = event.target.value
        setBusy(true)
        if (await mutate({ mode })) {
          setValues(current => ({ ...current, mode }))
          say(t('saved'), 'success')
        }
        setBusy(false)
      }, [mutate, say, t])

      const saveManual = useCallback(async () => {
        if (!validProxy(draftProxy)) { say(t('invalid'), 'error'); return }
        setBusy(true)
        if (await mutate({ mode: 'manual', proxy: draftProxy, exceptions: draftExceptions, extraExceptions: draftExtra })) {
          setValues(current => ({ ...current, mode: 'manual', proxy: draftProxy, exceptions: draftExceptions, extraExceptions: draftExtra }))
          say(t('saved'), 'success')
        }
        setBusy(false)
      }, [draftExceptions, draftExtra, draftProxy, mutate, say, t])

      const saveExtra = useCallback(async () => {
        setBusy(true)
        if (await mutate({ extraExceptions: draftExtra })) {
          setValues(current => ({ ...current, extraExceptions: draftExtra }))
          say(t('saved'), 'success')
        }
        setBusy(false)
      }, [draftExtra, mutate, say, t])

      const testConnection = useCallback(async () => {
        if (!validProxy(draftProxy)) { say(t('invalid'), 'error'); return }
        setBusy(true)
        say('')
        if (!await mutate({ mode: 'manual', proxy: draftProxy, exceptions: draftExceptions, extraExceptions: draftExtra })) {
          setBusy(false)
          return
        }
        await refresh()
        const token = String(Date.now())
        if (!await mutate({ testRequest: token })) { setBusy(false); return }
        let result
        try {
          for (let attempt = 0; attempt < 14; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 700))
            const view = await readView()
            if (view?.value?.testRequest === token && view.value.testResult) {
              result = JSON.parse(view.value.testResult)
              break
            }
          }
        } catch (error) {
          result = { ok: false, reason: error?.message ?? String(error) }
        }
        if (result === undefined) result = { ok: false, reason: 'timeout' }
        say(result.ok
          ? `${t('testOk')}${result.status ? ` (${result.status})` : ''}`
          : `${t('testFail')}: ${result.reason ?? ''}`, result.ok ? 'success' : 'error')
        setBusy(false)
      }, [draftExceptions, draftExtra, draftProxy, mutate, readView, refresh, say, t])

      const mode = values.mode ?? 'off'
      const envOverride = values.envOverride ?? ''
      const systemProxy = values.systemProxy ?? ''
      const systemExceptions = values.systemExceptions ?? ''
      const testResult = values.testResult ?? ''
      let parsedResult
      try { parsedResult = testResult === '' ? undefined : JSON.parse(testResult) } catch { parsedResult = undefined }
      const feedback = message !== '' ? message
        : parsedResult === undefined ? ''
          : parsedResult.ok ? t('testOk') : `${t('testFail')}: ${parsedResult.reason ?? ''}`

      return h('section', { className: 'np-root', 'aria-label': t('nav') },
        h('style', null, `
.np-root{color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.np-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:18px 20px;margin:16px 0}
.np-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px}
.np-title{font-size:15px;font-weight:600}
.np-desc{color:var(--dsw-alias-label-secondary);margin-top:4px}
.np-select{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:8px 12px;min-width:150px;cursor:pointer}
.np-row{margin-top:18px}
.np-label{display:block;font-weight:500;margin-bottom:7px}
.np-input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:10px 12px;font:inherit}
.np-input::placeholder{color:var(--dsw-alias-state-idle-primary)}
.np-textarea{min-height:64px;resize:vertical;line-height:1.5}
.np-info{color:var(--dsw-alias-label-secondary);line-height:1.7;word-break:break-all}
.np-actions{display:flex;gap:10px;margin-top:16px}
.np-button{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:8px 14px;font:inherit;cursor:pointer}
.np-button:disabled{opacity:.6;cursor:default}
.np-feedback{margin:12px 0 0;color:var(--dsw-alias-brand-primary)}
.np-feedback.np-error{color:var(--dsw-alias-state-error-primary)}
.np-feedback.np-success{color:var(--dsw-alias-state-success-primary)}
.np-warn{margin:12px 0 0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary)}
.np-note{margin:12px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}
`),
        h('div', { className: 'np-card' },
          h('div', { className: 'np-head' },
            h('div', null,
              h('div', { className: 'np-title' }, t('title')),
              h('div', { className: 'np-desc' }, t('description')),
            ),
            h('select', {
              className: 'np-select',
              value: mode,
              disabled: busy,
              'aria-label': t('title'),
              onChange: selectMode,
            },
              h('option', { value: 'off' }, t('off')),
              h('option', { value: 'system' }, t('system')),
              h('option', { value: 'manual' }, t('manual')),
            ),
          ),
          mode === 'system' && h('div', { className: 'np-row np-info' },
            h('div', null, t('currentSystem'), ' ', systemProxy || t('noSystem')),
            h('div', null, t('exceptions'), ' ', systemExceptions || '-'),
          ),
          mode === 'manual' && h('div', null,
            h('div', { className: 'np-row' },
              h('label', { className: 'np-label', htmlFor: 'np-proxy' }, t('proxyAddress')),
              h('input', {
                id: 'np-proxy', className: 'np-input', value: draftProxy,
                placeholder: t('proxyPlaceholder'), spellCheck: false,
                onChange: event => setDraftProxy(event.target.value),
              }),
            ),
            h('div', { className: 'np-row' },
              h('label', { className: 'np-label', htmlFor: 'np-exceptions' }, t('bypass')),
              h('input', {
                id: 'np-exceptions', className: 'np-input', value: draftExceptions,
                placeholder: t('bypassPlaceholder'), spellCheck: false,
                onChange: event => setDraftExceptions(event.target.value),
              }),
            ),
            h('div', { className: 'np-actions' },
              h('button', { className: 'np-button', disabled: busy, onClick: saveManual }, t('save')),
              h('button', { className: 'np-button', disabled: busy, onClick: testConnection },
                busy ? t('testing') : t('test')),
            ),
          ),
          h('div', { className: 'np-row' },
            h('label', { className: 'np-label', htmlFor: 'np-extra' }, t('extraBypass')),
            h('textarea', {
              id: 'np-extra', className: 'np-input np-textarea', value: draftExtra,
              rows: 2, placeholder: t('extraPlaceholder'), spellCheck: false,
              onChange: event => setDraftExtra(event.target.value),
            }),
            h('p', { className: 'np-note' }, t('extraHelp')),
            h('div', { className: 'np-actions' },
              h('button', { className: 'np-button', disabled: busy, onClick: saveExtra }, t('saveBypass')),
            ),
          ),
          envOverride !== '' && h('p', { className: 'np-warn', role: 'status' },
            t('envOverride'), ' ', envOverride),
          feedback !== '' && h('p', {
            className: `np-feedback${feedbackKind === 'error' ? ' np-error' : feedbackKind === 'success' ? ' np-success' : ''}`,
            role: feedbackKind === 'error' ? 'alert' : 'status',
          }, feedback),
          h('p', { className: 'np-note' }, t('restart')),
          h('p', { className: 'np-note' }, t('scope')),
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.settings'],
      apply(ctx) {
        ctx.effect(() => {
          const disposers = [
            ctx.locale.register('networkProxy', 'en', en),
            ctx.locale.register('networkProxy', 'zh', zh),
          ]
          return () => { for (const dispose of disposers) dispose() }
        }, 'network-proxy: locale')
        const t = ctx.locale.bind('networkProxy')
        const api = {
          describe: () => ctx.remote.settings.describe(),
          mutate: (ns, ops, revision) => ctx.remote.settings.mutate(ns, ops, revision),
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'network-proxy',
          order: 30,
          label: () => t('nav'),
          locale: 'networkProxy',
          inject: () => ({ t, api }),
        }, Panel))
      },
    }
  },
})
