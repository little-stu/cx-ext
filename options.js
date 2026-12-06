// 设置页逻辑：读写 chrome.storage.local 里的 cfg
const DEFAULTS = {
  answerMode: 'api',
  api: {
    baseURL: 'https://api.deepseek.com/v1',
    key: '',
    model: 'deepseek-flash',
    maxTokens: 800,
    temperature: 0,
    timeoutMs: 60000
  },
  rate: 2,
  mute: true,
  autoNext: true,
  skipTest: true,
  testMode: 'off',
  resume: true,
  stallTimeoutMs: 75000,
  maxRetry: 2,
  panel: true
};

const $ = id => document.getElementById(id);
const statusEl = $('status');

function flash(msg, ok = true) {
  statusEl.textContent = msg;
  statusEl.style.color = ok ? '#059669' : '#dc2626';
  setTimeout(() => { statusEl.textContent = ''; }, 2500);
}

function merge(base, over) {
  const out = JSON.parse(JSON.stringify(base));
  if (!over) return out;
  for (const k in over) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k])) out[k] = merge(out[k] || {}, over[k]);
    else if (over[k] !== undefined) out[k] = over[k];
  }
  return out;
}

function fill(cfg) {
  $('baseURL').value = cfg.api.baseURL || '';
  $('key').value = cfg.api.key || '';
  $('model').value = cfg.api.model || '';
  $('answerMode').value = cfg.answerMode || 'api';
  $('rate').value = String(cfg.rate || 2);
  $('mute').value = cfg.mute ? '1' : '0';
  $('resume').value = cfg.resume ? '1' : '0';
  $('testMode').value = cfg.testMode || 'off';
  $('autoSubmit').value = cfg.autoSubmit ? '1' : '0';
}

function read() {
  return {
    api: {
      baseURL: $('baseURL').value.trim(),
      key: $('key').value.trim(),
      model: $('model').value.trim() || 'deepseek-chat'
    },
    answerMode: $('answerMode').value,
    rate: parseFloat($('rate').value) || 1,
    mute: $('mute').value === '1',
    resume: $('resume').value === '1',
    testMode: $('testMode').value,
    autoSubmit: $('autoSubmit').value === '1'
  };
}

chrome.storage.local.get(['cfg'], r => {
  fill(merge(DEFAULTS, (r && r.cfg) || {}));
});

$('save').addEventListener('click', () => {
  const cfg = merge(DEFAULTS, read());
  if (cfg.answerMode === 'api' && !cfg.api.key) {
    flash('还没填 API Key', false);
    return;
  }
  if (!/^https?:\/\//.test(cfg.api.baseURL)) {
    flash('接口地址要以 http(s):// 开头', false);
    return;
  }
  if (cfg.testMode === 'shot' && (!cfg.api.baseURL || !cfg.api.key || !cfg.api.model)) {
    flash('截图模式需要先填好上面的接口三项', false);
    return;
  }
  chrome.storage.local.set({ cfg }, () => flash('已保存，刷新课程页生效'));
});

$('reset').addEventListener('click', () => {
  chrome.storage.local.remove('cfg', () => {
    fill(DEFAULTS);
    flash('已恢复默认');
  });
});
