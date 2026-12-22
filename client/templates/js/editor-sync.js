// Shared by React and legacy editors. The reader contains editable data only, not tabs/results.
globalThis.XpEditorSync = {
  create(api, readState = () => null) {
    const documentId = crypto.randomUUID();
    let reader = readState, baseline, current;
    let version = 0, unsubscribe, revision, disposed = false;
    let scheduled = false, checkGeneration = 0, tracker = 0, hasSubscription = false, clickTimer, noticeTimer;
    const pending = [];
    const indicators = new Set(document.querySelectorAll?.('[data-editor-unsaved]') || []);
    const updateIndicator = element => {
      const hidden = current === baseline;
      if (element.hidden !== hidden) element.hidden = hidden;
    };
    const send = message => {
      const prepared = { ...message, editorDocument: documentId, editorVersion: version };
      if (revision === undefined) pending.push(prepared);
      else api.postMessage({ ...prepared, editorRevision: revision });
    };
    const report = command => {
      for (const element of indicators) updateIndicator(element);
      api.postMessage({ command, document: documentId, version, dirty: current !== baseline });
    };
    const cancelScheduled = () => {
      scheduled = false; checkGeneration++;
      if (clickTimer !== undefined) { clearTimeout(clickTimer); clickTimer = undefined; }
    };
    const changed = () => {
      cancelScheduled();
      if (disposed) return;
      const next = JSON.stringify(reader());
      if (next === current) return;
      removeReloadNotice();
      current = next; version++; report('EditorSync.state');
    };
    const scheduleChanged = () => {
      if (disposed || scheduled) return;
      scheduled = true;
      const generation = ++checkGeneration;
      queueMicrotask(() => {
        if (!disposed && scheduled && generation === checkGeneration) changed();
      });
    };
    const removeReloadNotice = () => {
      if(noticeTimer!==undefined){clearTimeout(noticeTimer);noticeTimer=undefined;}
      document.getElementById('xp-editor-reloaded')?.remove();
    };
    const removeBanner = () => {document.getElementById('xp-editor-conflict')?.remove();removeReloadNotice();};
    const sync = {
      postMessage(message) { if (!disposed) { changed(); send(message); } },
      acceptSavedChange(apply){
        if(disposed)return false;
        changed();const wasClean=current===baseline;
        const applied=apply();changed();
        if(applied!==false&&wasClean){baseline=current;report('EditorSync.state');}
        return applied;
      },
      getState: () => api.getState(), setState: state => api.setState(state),
      // React mounts after this controller is created. Bind late indicators
      // without serializing the form again or creating another dirty state.
      bindDirtyIndicator(element) {
        if (disposed || !element) return () => {};
        indicators.add(element); updateIndicator(element);
        return () => { indicators.delete(element); };
      },
      reset() {
        cancelScheduled();
        if (disposed) return;
        current = baseline = JSON.stringify(reader()); version++; revision = undefined; pending.length = 0;
        report('EditorSync.ready'); removeBanner();
      },
      track(read, subscribe) {
        if (disposed) return () => {};
        unsubscribe?.(); reader = read; hasSubscription = !!subscribe; sync.reset();
        const owner = ++tracker;
        const subscription = subscribe?.(() => { if (owner === tracker) scheduleChanged(); });
        unsubscribe = subscription;
        return () => {
          subscription?.();
          if (owner === tracker) { unsubscribe = undefined; hasSubscription = false; cancelScheduled(); }
        };
      },
      dispose() {
        if (disposed) return;
        disposed = true; cancelScheduled(); removeReloadNotice(); unsubscribe?.(); pending.length = 0; indicators.clear();
        for (const event of ['input', 'change', 'click']) document.removeEventListener?.(event, onPassiveEvent, true);
        document.removeEventListener?.('keydown', onSaveShortcut, true);
        window.removeEventListener?.('message', receive);
        window.removeEventListener?.('unload', sync.dispose);
      }
    };
    // React stores already report mutations. Also serializing their entire state
    // from a capturing DOM listener duplicates the same keystroke/validation pass.
    const onPassiveEvent = event => {
      if (disposed || hasSubscription) return;
      // Native click dispatch can checkpoint microtasks after a capturing
      // listener, before onclick adds/removes a row. Inspect after dispatch.
      // A synchronous Save/reset cancels this timer and performs its one read.
      if (event?.type === 'click') {
        if (clickTimer === undefined) clickTimer = setTimeout(() => { clickTimer = undefined; scheduleChanged(); }, 0);
      } else scheduleChanged();
    };
    for (const event of ['input', 'change', 'click']) document.addEventListener(event, onPassiveEvent, true);
    const onSaveShortcut = event => {
      const mac = /Mac/i.test(navigator.platform);
      const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!primary || event.shiftKey || event.altKey || event.isComposing || event.code !== 'KeyS') return;
      const button = document.querySelector('[data-editor-save]');
      if (!button) return;
      // VS Code forwards window keydown even when the default is prevented.
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && !button.disabled && !button.closest('[inert]')) button.click();
    };
    document.addEventListener('keydown', onSaveShortcut, true);
    const reloadButton = label => {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
      button.style.cssText = 'max-width:100%;white-space:normal;padding:4px 8px;cursor:pointer;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:1px solid var(--vscode-button-border,transparent)';
      button.addEventListener('click', () => sync.postMessage({ command: 'EditorSync.reload', document: documentId }));
      return button;
    };
    const receive = ({ data: message }) => {
      if (disposed) return;
      if (message.document === documentId && (message.command === 'EditorSync.bound' || message.command === 'EditorSync.sources')) {
        const show = message.command === 'EditorSync.bound' ? message.showSources : message.visible;
        document.documentElement?.classList?.toggle('xp-show-sources', show === true);
      }
      if (message.command === 'EditorSync.bound' && message.document === documentId) {
        revision = message.revision;
        for (const prepared of pending.splice(0)) api.postMessage({ ...prepared, editorRevision: revision });
      } else if (message.command === 'EditorSync.restored' && message.document === documentId && message.revision === revision) {
        // The original disk bytes returned. Only the warning is obsolete: the
        // editable draft, dirty baseline, version and current binding stay intact.
        document.getElementById('xp-editor-conflict')?.remove();
      } else if (message.command === 'EditorSync.prepareReload') {
        changed();
        const clean = current === baseline;
        if (clean) document.body.inert = true;
        api.postMessage({ command: 'EditorSync.reloadReply', document: documentId, clean });
      } else if (message.command === 'EditorSync.unlock') {
        document.body.inert = false;
      } else if (message.command === 'EditorSync.requestState') {
        changed(); revision = undefined; report('EditorSync.ready');
      } else if (message.command === 'EditorSync.saved' && message.document === documentId) {
        changed();
        if (message.version === version) { baseline = current; report('EditorSync.state'); removeBanner(); }
      } else if (message.command === 'EditorSync.reloaded') {
        changed();
        const matches = message.document === undefined ||
          message.document === documentId && message.version === version;
        // Typing can arrive even after the backend's final check, while its
        // acknowledgement is in flight. Only the acknowledged document/version
        // may reset; an older page's acknowledgement has no authority here.
        if (!matches) return;
        document.body.inert = false;
        sync.reset();
        if(message.text&&message.automatic!==false){
          const notice=document.createElement('div');notice.id='xp-editor-reloaded';notice.setAttribute('role','status');
          notice.style.cssText='position:sticky;top:0;z-index:10000;padding:8px 10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere;color:var(--vscode-foreground);background:var(--vscode-textBlockQuote-background);border:1px solid var(--vscode-focusBorder)';
          const text=document.createElement('span');text.textContent=message.text;
          text.style.cssText='flex:1 1 220px;min-width:0';notice.append(text);
          if(typeof message.reloadLabel==='string'&&message.reloadLabel)notice.append(reloadButton(message.reloadLabel));
          const dismiss=document.createElement('button');dismiss.type='button';dismiss.textContent='×';
          dismiss.setAttribute('aria-label',message.dismissLabel||'Dismiss');dismiss.setAttribute('title',message.dismissLabel||'Dismiss');
          dismiss.addEventListener('click',removeReloadNotice);notice.append(dismiss);
          document.body.prepend(notice);
          noticeTimer=setTimeout(()=>{
            if(!disposed&&document.getElementById('xp-editor-reloaded')===notice){noticeTimer=undefined;notice.remove();}
          },8000);
        }
      } else if (message.command === 'EditorSync.conflict') {
        if(message.document!==undefined&&message.document!==documentId||message.revision!==undefined&&message.revision!==revision)return;
        removeBanner();
        const banner = document.createElement('div');
        banner.id = 'xp-editor-conflict'; banner.setAttribute('role', 'alert');
        banner.style.cssText = 'position:sticky;top:0;z-index:10000;padding:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere;background:var(--vscode-inputValidation-warningBackground,#604900);color:var(--vscode-inputValidation-warningForeground,var(--vscode-foreground));border:1px solid var(--vscode-inputValidation-warningBorder,#aa8800)';
        const text = document.createElement('span'); text.textContent = message.text + ' ';
        text.style.cssText = 'flex:1 1 220px;min-width:0';
        banner.append(text, reloadButton(message.reloadLabel)); document.body.prepend(banner);
      }
    };
    window.addEventListener('message', receive);
    window.addEventListener('unload', sync.dispose, { once: true });
    sync.reset();
    return sync;
  }
};
