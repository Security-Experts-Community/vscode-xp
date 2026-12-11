(() => {
	const vscode = acquireVsCodeApi();
	const textInput = document.getElementById('event-text');
	const fileList = document.getElementById('file-list');
	const mimeSelect = document.getElementById('mime-type');
	const customMimeInput = document.getElementById('custom-mime');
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

	function isFormatHidden(source) {
		return source === 'files' && selectedPaths.length > 0 && evtxOnly;
	}

	function getMime(source) {
		if (isFormatHidden(source) || mimeSelect.value === '') {
			return undefined;
		}
		if (mimeSelect.value === 'other') {
			return customMimeInput.value.trim() || undefined;
		}
		return mimeSelect.value;
	}

	function hasInput(source) {
		return source === 'text' ? textInput.value.trim().length > 0 : selectedPaths.length > 0;
	}

	function canRun(source) {
		const hasRequiredMime = isFormatHidden(source) || mimeSelect.value !== 'other' || Boolean(getMime(source));
		return !busy && hasInput(source) && hasRequiredMime;
	}

	function updateControls() {
		const source = getSource();
		const formatHidden = isFormatHidden(source);

		document.querySelectorAll('input[name="source"]').forEach((input) => {
			input.disabled = busy;
		});
		Object.entries(sourcePanels).forEach(([name, panel]) => {
			panel.hidden = source !== name;
		});
		document.getElementById('choose-files').disabled = busy;
		textInput.disabled = busy;
		document.getElementById('word-wrap').disabled = busy;
		mimeSelect.disabled = busy || formatHidden;
		customMimeInput.disabled = busy || formatHidden;
		document.getElementById('format-section').hidden = formatHidden;
		document.getElementById('normalize').disabled = !canRun(source);
		document.getElementById('correlate').disabled = !canRun(source);
		document.getElementById('custom-mime-section').hidden = mimeSelect.value !== 'other' || formatHidden;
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
	mimeSelect.addEventListener('change', updateControls);
	customMimeInput.addEventListener('input', updateControls);
	document.getElementById('word-wrap').addEventListener('change', updateWordWrap);
	document.getElementById('choose-files').addEventListener('click', () => {
		vscode.postMessage({ command: 'chooseFiles' });
	});

	document.querySelectorAll('.actions button').forEach((button) => {
		button.addEventListener('click', () => {
			const source = getSource();
			if (!canRun(source)) {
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
			const mime = getMime(source);
			if (mime !== undefined) {
				message.mime = mime;
			}
			vscode.postMessage(message);
		});
	});

	document.querySelectorAll('[data-file]').forEach((button) => {
		button.addEventListener('click', () => {
			vscode.postMessage({ command: 'openResult', file: button.dataset.file });
		});
	});

	window.addEventListener('message', ({ data }) => {
		switch (data.command) {
			case 'selectedFiles':
				selectedPaths = Array.isArray(data.paths) ? data.paths : [];
				evtxOnly = Boolean(data.evtxOnly);
				renderFiles();
				updateControls();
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
				group.append(root, pre);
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
