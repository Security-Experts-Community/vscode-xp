(() => {
	const vscode = acquireVsCodeApi();
	const textInput = document.getElementById('event-text');
	const fileList = document.getElementById('file-list');
	const envelope = document.getElementById('envelope');
	const envelopeOptions = document.getElementById('envelope-options');
	const sourcePanels = {
		text: document.getElementById('text-source'),
		files: document.getElementById('file-source')
	};
	let selectedPaths = [];
	let evtxOnly = false;
	let busy = false;

	function getSource() {
		return document.querySelector('input[name="source"]:checked').value;
	}

	function hasInput(source) {
		return source === 'text' ? textInput.value.trim().length > 0 : selectedPaths.length > 0;
	}

	function updateControls() {
		const source = getSource();
		const isText = source === 'text';
		const canRun = !busy && hasInput(source);

		document.querySelectorAll('input[name="source"]').forEach((input) => {
			input.disabled = busy;
		});
		Object.entries(sourcePanels).forEach(([name, panel]) => {
			panel.hidden = source !== name;
		});
		document.getElementById('choose-files').hidden = isText;
		document.getElementById('choose-files').disabled = busy;
		document.getElementById('text-label').hidden = !isText;
		document.getElementById('word-wrap-option').hidden = !isText;
		textInput.readOnly = busy;
		document.getElementById('word-wrap').disabled = busy;
		envelope.hidden = !isText && evtxOnly;
		envelope.disabled = !canRun;
		if (envelope.hidden || envelope.disabled) {
			setEnvelopeMenu(false);
		}
		document.getElementById('normalize').disabled = !canRun;
		document.getElementById('correlate').disabled = !canRun;
		document.getElementById('empty-files').hidden = selectedPaths.length > 0;
	}

	function renderFiles() {
		fileList.replaceChildren();
		selectedPaths.forEach((filePath) => {
			const item = document.createElement('li');
			item.className = 'file-item';
			item.textContent = filePath;
			fileList.append(item);
		});
	}

	function updateWordWrap() {
		const enabled = document.getElementById('word-wrap').checked;
		textInput.wrap = enabled ? 'soft' : 'off';
		textInput.classList.toggle('no-wrap', !enabled);
	}

	document.querySelectorAll('input[name="source"]').forEach((input) => {
		input.addEventListener('change', updateControls);
	});
	textInput.addEventListener('input', updateControls);
	function setEnvelopeMenu(open) {
		envelopeOptions.hidden = !open;
		envelope.setAttribute('aria-expanded', String(open));
	}

	envelope.addEventListener('click', () => setEnvelopeMenu(envelopeOptions.hidden));
	document.addEventListener('click', (event) => {
		if (!event.target.closest('.envelope-picker')) {
			setEnvelopeMenu(false);
		}
	});
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' && !envelopeOptions.hidden) {
			setEnvelopeMenu(false);
			envelope.focus();
		}
	});
	envelopeOptions.addEventListener('click', (event) => {
		const option = event.target.closest('button[data-mime]');
		if (!option || busy) return;
		const source = getSource();
		busy = true;
		updateControls();
		vscode.postMessage({
			command: 'wrapEvents', source, mime: option.dataset.mime,
			...(source === 'text' ? { text: textInput.value } : {})
		});
	});
	document.getElementById('word-wrap').addEventListener('change', updateWordWrap);
	document.getElementById('choose-files').addEventListener('click', () => {
		vscode.postMessage({ command: 'chooseFiles' });
	});

	document.querySelectorAll('.actions button').forEach((button) => {
		button.addEventListener('click', () => {
			const source = getSource();
			if (busy || !hasInput(source)) {
				return;
			}

			busy = true;
			document.getElementById('results').hidden = true;
			document.getElementById('normalized-result').hidden = true;
			document.getElementById('correlated-result').hidden = true;
			document.getElementById('correlated-groups').replaceChildren();
			document.getElementById('summary').textContent = '';
			updateControls();

			const message = {
				command: button.id === 'normalize' ? 'normalize' : 'correlate',
				source
			};
			if (source === 'text') {
				message.text = textInput.value;
			}
			vscode.postMessage(message);
		});
	});

	document.getElementById('results').addEventListener('click', (event) => {
		const button = event.target.closest('button[data-file]');
		if (button) {
			vscode.postMessage({ command: 'openResult', file: button.dataset.file });
		}
	});

	window.addEventListener('message', ({ data }) => {
		switch (data.command) {
			case 'selectedFiles':
				selectedPaths = Array.isArray(data.paths) ? data.paths : [];
				evtxOnly = Boolean(data.evtxOnly);
				document.getElementById('file-preview').hidden = true;
				document.getElementById('preview-text').textContent = '';
				renderFiles();
				updateControls();
				break;
			case 'wrappedText':
				textInput.value = data.text;
				break;
			case 'wrappedFiles':
				document.getElementById('preview-text').textContent = data.text;
				document.getElementById('partial-preview').hidden = !data.truncated;
				document.getElementById('file-preview').hidden = false;
				break;
			case 'normalizedEvents':
				document.getElementById('summary').textContent = data.summary;
				document.getElementById('normalized-result').hidden = false;
				document.getElementById('results').hidden = false;
				break;
			case 'correlatedEvents': {
				const root = document.createElement('h4');
				root.textContent = data.root;
				const pre = document.createElement('pre');
				const code = document.createElement('code');
				const highlighted = window.hljs?.highlightAuto(data.events).value;
				if (highlighted) {
					code.innerHTML = highlighted;
				} else {
					code.textContent = data.events;
				}
				pre.append(code);

				const group = document.createElement('article');
				group.className = 'correlated-group';
				const header = document.createElement('header');
				header.append(root);
				if (data.resultId) {
					const button = document.getElementById('open-correlated').content.firstElementChild.cloneNode(true);
					button.dataset.file = data.resultId;
					header.append(button);
				}
				group.append(header, pre);
				document.getElementById('correlated-groups').append(group);
				document.getElementById('correlated-result').hidden = false;
				document.getElementById('results').hidden = false;
				break;
			}
			case 'finished':
				busy = false;
				updateControls();
				break;
		}
	});

	updateWordWrap();
	updateControls();
})();
