import { t, enableLanguageSwitch, takeDraft } from './i18n';
import { basicSetup, EditorView } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { examples } from './examples';
import { createCompiler, runCode, type CompileFailure, type CompileResult, type LogEntry } from './runtime';
import './style.css';

declare const __APP_VERSION__: string;
declare const __BUILD_COMMIT__: string;

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing playground element: ${id}`);
  return found as T;
}

const compileButton = element<HTMLButtonElement>('compile-button');
const runButton = element<HTMLButtonElement>('run-button');
const stopButton = element<HTMLButtonElement>('stop-button');
const copyButton = element<HTMLButtonElement>('copy-button');
const downloadButton = element<HTMLButtonElement>('download-button');
const exampleSelect = element<HTMLSelectElement>('example-select');
const consoleOutput = element('console-output');
const compiler = createCompiler();
const encoder = new TextEncoder();
const draft = takeDraft();
let selectedExample = examples.find(example => example.id === draft?.id) ?? examples[0];
let compiled: CompileResult | undefined;
let compiledSource: string | undefined;
let compiling = false;
let running = false;
let compilationGeneration = 0;
let runGeneration = 0;
let activeRun: ReturnType<typeof runCode> | undefined;
let errorLocation: { line: number; column: number } | undefined;
let logCount = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const sourceEditor = new EditorView({
  doc: draft?.source ?? selectedExample.source,
  extensions: [
    basicSetup,
    javascript(),
    EditorView.contentAttributes.of({ 'aria-label': t.sourceEditor, 'aria-multiline': 'true', spellcheck: 'false' }),
    EditorView.updateListener.of(update => {
      if (!update.docChanged) return;
      updateSourceSize();
      updateButtons();
      element('runtime-details').hidden = true;
      if (!compiling) {
        element('app-status').textContent = t.edited;
        element('output-caption').textContent = compiled ? t.stale : t.waiting;
      }
      hideError();
    }),
    EditorView.domEventHandlers({
      keydown(event) {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          if (!compiling) void compileSource();
          return true;
        }
        return false;
      },
    }),
  ],
  parent: element('source-editor'),
});

const outputEditor = new EditorView({
  doc: t.placeholder,
  extensions: [
    basicSetup,
    javascript(),
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    EditorView.contentAttributes.of({ 'aria-label': t.outputEditor, 'aria-readonly': 'true', tabindex: '0' }),
    EditorView.theme({
      '&': { color: '#b8c6e3', backgroundColor: '#1b2438' },
      '.cm-gutters': { backgroundColor: '#1b2438', color: '#5c6c8c', border: 'none' },
      '.cm-activeLine': { backgroundColor: 'transparent' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#8194ba' },
      '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#394b70' },
      '.cm-cursor': { borderLeftColor: '#afc0e6' },
      '.cm-matchingBracket': { backgroundColor: '#405475', color: '#fff' },
      '.cm-searchMatch': { backgroundColor: '#5b4f23' },
    }, { dark: true }),
  ],
  parent: element('output-editor'),
});

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes.toLocaleString(document.documentElement.lang)} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function updateSourceSize(): void {
  element('source-size').textContent = formatBytes(encoder.encode(sourceEditor.state.doc.toString()).byteLength);
}

function updateRuntimeDetails(result: CompileResult): void {
  const runtime = result.stats.runtime;
  element('runtime-details').hidden = !runtime;
  if (!runtime) return;
  const labels = { sync: t.sync, async: t.async, generator: t.generator, 'async-generator': t.asyncGenerator };
  element('runtime-summary').textContent = ` · ${runtime.instructionCount.toLocaleString(document.documentElement.lang)} ${t.instructions}`;
  element('runtime-modes').textContent = runtime.executionModes.map(mode => labels[mode]).join(t.separator);
}

function updateButtons(): void {
  const current = Boolean(compiled && compiledSource === sourceEditor.state.doc.toString());
  compileButton.disabled = compiling;
  compileButton.setAttribute('aria-busy', String(compiling));
  runButton.disabled = !current || compiling || running;
  stopButton.disabled = !compiling && !running;
  copyButton.disabled = !current || compiling;
  downloadButton.disabled = !current || compiling;
}

function hideError(): void {
  element('error-panel').hidden = true;
  errorLocation = undefined;
}

function showError(error: unknown, title = t.failed): void {
  const failure = error instanceof Error ? error as CompileFailure : new Error(String(error)) as CompileFailure;
  element('error-title').textContent = title;
  const location = failure.line
    ? `${failure.filename || 'playground.js'}:${failure.line}:${failure.column ?? 1}`
    : '';
  element('error-message').textContent = [failure.code, location, failure.message].filter(Boolean).join(' · ');
  errorLocation = failure.line ? { line: failure.line, column: failure.column ?? 1 } : undefined;
  element('error-location').hidden = !errorLocation;
  element('error-panel').hidden = false;
}

function setRunStatus(status: string, text: string): void {
  element('run-status').dataset.state = status;
  element('run-status').dataset.status = status;
  element('run-status-text').textContent = text;
}

function stopExecution(): void {
  activeRun?.stop();
  activeRun = undefined;
  running = false;
}

async function compileSource(): Promise<void> {
  stopExecution();
  const generation = ++compilationGeneration;
  const source = sourceEditor.state.doc.toString();
  compiling = true;
  hideError();
  element('app-status').textContent = t.compiling;
  element('output-caption').textContent = t.busy;
  element('runtime-details').hidden = true;
  updateButtons();
  try {
    const result = await compiler.compile(source);
    if (generation !== compilationGeneration) return;
    compiled = result;
    compiledSource = source;
    outputEditor.dispatch({ changes: { from: 0, to: outputEditor.state.doc.length, insert: result.code } });
    element('metric-duration').textContent = `${result.durationMs.toFixed(1)} ms`;
    element('metric-size').textContent = formatBytes(encoder.encode(result.code).byteLength);
    element('metric-bytecode').textContent = result.stats.bytecodeWords.toLocaleString(document.documentElement.lang);
    element('metric-functions').textContent = result.stats.functionCount.toLocaleString(document.documentElement.lang);
    const current = source === sourceEditor.state.doc.toString();
    if (current) updateRuntimeDetails(result);
    element('output-caption').textContent = current ? t.success : t.stale;
    element('app-status').textContent = current ? t.ready : t.edited;
  } catch (error) {
    if (generation !== compilationGeneration) return;
    compiled = undefined;
    compiledSource = undefined;
    showError(error);
    element('output-caption').textContent = t.failed;
    element('app-status').textContent = t.correct;
    outputEditor.dispatch({ changes: { from: 0, to: outputEditor.state.doc.length, insert: t.diagnostic } });
    for (const id of ['metric-duration', 'metric-size', 'metric-bytecode', 'metric-functions']) element(id).textContent = '—';
  } finally {
    if (generation === compilationGeneration) {
      compiling = false;
      updateButtons();
    }
  }
}

function clearConsole(): void {
  consoleOutput.replaceChildren();
  const message = document.createElement('p');
  message.id = 'console-empty';
  message.className = 'console-empty';
  message.textContent = t.empty;
  consoleOutput.append(message);
  logCount = 0;
  element('console-count').textContent = '0';
}

function addLog(entry: LogEntry): void {
  if (logCount >= 201) return;
  document.getElementById('console-empty')?.remove();
  const row = document.createElement('div');
  row.className = 'console-entry';
  row.dataset.level = entry.level;
  const prefix = document.createElement('span');
  prefix.className = 'log-prefix';
  prefix.setAttribute('aria-hidden', 'true');
  prefix.textContent = entry.level === 'error' ? '×' : entry.level === 'warn' ? '!' : '›';
  const message = document.createElement('span');
  message.className = 'log-text';
  message.textContent = entry.text.slice(0, 4_000);
  row.append(prefix, message);
  consoleOutput.append(row);
  logCount++;
  element('console-count').textContent = String(logCount);
  consoleOutput.scrollTop = consoleOutput.scrollHeight;
}

function runCompiled(): void {
  if (!compiled || compiledSource !== sourceEditor.state.doc.toString() || compiling || running) return;
  stopExecution();
  hideError();
  clearConsole();
  const generation = ++runGeneration;
  running = true;
  updateButtons();
  try {
    activeRun = runCode(compiled.code, {
      onLog(entry) {
        if (generation === runGeneration) addLog(entry);
      },
      onStatus(status) {
        if (generation !== runGeneration) return;
        const labels = { running: t.running, completed: t.completed, stopped: t.stopped, timeout: t.timeout };
        setRunStatus(status, labels[status]);
        if (status !== 'running') {
          running = false;
          activeRun = undefined;
          if (status === 'timeout') addLog({ level: 'warn', text: t.timeoutNote });
          if (status === 'completed' && logCount === 0) {
            element('console-empty').textContent = t.noLogs;
          }
          updateButtons();
        }
      },
      onError(message) {
        if (generation !== runGeneration) return;
        running = false;
        activeRun = undefined;
        setRunStatus('error', t.runFailed);
        addLog({ level: 'error', text: message });
        updateButtons();
      },
    });
  } catch (error) {
    running = false;
    setRunStatus('error', t.runFailed);
    addLog({ level: 'error', text: error instanceof Error ? error.message : String(error) });
    updateButtons();
  }
}

function resetToExample(): void {
  stopExecution();
  ++runGeneration;
  compiler.cancel();
  ++compilationGeneration;
  compiling = false;
  sourceEditor.dispatch({ changes: { from: 0, to: sourceEditor.state.doc.length, insert: selectedExample.source }, selection: { anchor: 0 }, scrollIntoView: true });
  element('example-description').textContent = selectedExample.description;
  clearConsole();
  setRunStatus('idle', t.idle);
  void compileSource();
}

function toast(message: string): void {
  if (toastTimer) clearTimeout(toastTimer);
  element('toast').textContent = message;
  element('toast').hidden = false;
  toastTimer = setTimeout(() => { element('toast').hidden = true; }, 2_500);
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(t.copied);
  } catch {
    toast(t.manualCopy);
  }
}

for (const example of examples) {
  const option = document.createElement('option');
  option.value = example.id;
  option.textContent = example.label;
  exampleSelect.append(option);
}
exampleSelect.value = selectedExample.id;
enableLanguageSwitch(() => {
  const source = sourceEditor.state.doc.toString();
  return { id: selectedExample.id, source: source === selectedExample.source ? undefined : source };
});
exampleSelect.addEventListener('change', () => {
  selectedExample = examples.find(example => example.id === exampleSelect.value) || examples[0];
  resetToExample();
});
compileButton.addEventListener('click', () => { void compileSource(); });
runButton.addEventListener('click', runCompiled);
stopButton.addEventListener('click', () => {
  if (compiling) {
    ++compilationGeneration;
    compiler.cancel();
    compiling = false;
    element('app-status').textContent = t.cancelled;
    element('output-caption').textContent = t.cancelled;
  }
  stopExecution();
  updateButtons();
});
element('reset-button').addEventListener('click', resetToExample);
element('clear-console').addEventListener('click', clearConsole);
copyButton.addEventListener('click', () => { if (compiled) void copyText(compiled.code); });
downloadButton.addEventListener('click', () => {
  if (!compiled) return;
  const url = URL.createObjectURL(new Blob([compiled.code], { type: 'text/javascript;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'example.vm.js';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
});
element('error-location').addEventListener('click', () => {
  if (!errorLocation) return;
  const line = sourceEditor.state.doc.line(Math.min(Math.max(errorLocation.line, 1), sourceEditor.state.doc.lines));
  const anchor = Math.min(line.from + Math.max(errorLocation.column - 1, 0), line.to);
  sourceEditor.dispatch({ selection: { anchor }, scrollIntoView: true });
  sourceEditor.focus();
});
window.addEventListener('pagehide', () => {
  ++compilationGeneration;
  compiler.cancel();
  compiling = false;
  stopExecution();
  updateButtons();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) void compileSource();
});

element('version-label').textContent = `v${__APP_VERSION__}`;
element('commit-label').textContent = __BUILD_COMMIT__.slice(0, 8);
element('example-description').textContent = selectedExample.description;
updateSourceSize();
void compileSource();
