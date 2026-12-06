// ==UserScript==
// @name         超星个人助手（自用）
// @namespace    local.cx.helper
// @version      1.0
// @description  个人学习用：自动播放、自动答题（自带 API）、断点续跑。请只用于自己的账号。
// @match        https://mooc1.chaoxing.com/mycourse/studentstudy*
// @match        https://mooc1-1.chaoxing.com/mycourse/studentstudy*
// @grant        GM_xmlhttpRequest
// @connect      api.deepseek.com
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ============ 默认配置（在扩展「选项」页里改，不用动代码） ============ */
  const DEFAULTS = {
    answerMode: 'api',        // 'api' 自动答 / 'off' 只放视频
    api: {
      baseURL: 'https://api.deepseek.com/v1',
      key: '',
      model: 'deepseek-flash',
      maxTokens: 800,
      temperature: 0,
      timeoutMs: 60000
    },
    rate: 2,                  // 播放倍速
    mute: true,
    autoNext: true,
    skipTest: true,
    testMode: 'off',          // 'off' 跳过 / 'fill' 只填不交 / 'auto' 填并交 / 'shot' 截图问模型
    autoSubmit: false,        // 测试题自动提交（默认关，交给用户确认）
    resume: true,
    stallTimeoutMs: 75000,
    maxRetry: 2,
    docWaitSec: 30,           // 文档/PPT 任务点停留时长（秒）
    panel: true
  };

  const VERSION = '1.3.6';

  let CFG = JSON.parse(JSON.stringify(DEFAULTS));

  function mergeCfg(base, over) {
    const out = JSON.parse(JSON.stringify(base));
    if (!over) return out;
    for (const k in over) {
      if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k])) {
        out[k] = mergeCfg(out[k] || {}, over[k]);
      } else if (over[k] !== undefined) {
        out[k] = over[k];
      }
    }
    return out;
  }

  function loadCfg(done) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return done();
      chrome.storage.local.get(['cfg'], r => {
        if (r && r.cfg) CFG = mergeCfg(DEFAULTS, r.cfg);
        done();
      });
    } catch (e) { done(); }
  }
  /* ================================================================== */

  if (window.__CXH__) return;
  window.__CXH__ = true;

  const COURSE_ID = (new URLSearchParams(location.search)).get('courseId') || 'unknown';
  const LS_KEY = 'cxh.state.' + COURSE_ID;

  const S = {
    running: false, paused: false, phase: 'idle',
    items: [], i: 0, ct: 0, dur: 0, retry: 0,
    done: [], skipped: [], failed: [], qlog: [],
    pending: null, solving: false, startedAt: Date.now()
  };

  const logBuf = [];
  function log(msg) {
    const t = new Date().toTimeString().slice(0, 8);
    logBuf.push(t + ' ' + msg);
    if (logBuf.length > 80) logBuf.shift();
    if (panel.el) panel.render();
  }

  /* ---------------- 持久化 ---------------- */
  function save() {
    if (!CFG.resume) return;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        i: S.i, done: S.done, skipped: S.skipped, failed: S.failed,
        qlog: S.qlog.slice(-20), ts: Date.now()
      }));
    } catch (e) { }
  }
  function load() {
    if (!CFG.resume) return null;
    try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { return null; }
  }
  function clearState() { try { localStorage.removeItem(LS_KEY); } catch (e) { } }

  /* ---------------- 目录 ---------------- */
  function readCatalog() {
    return Array.from(document.querySelectorAll('div.posCatalog_select')).map(d => {
      const c = d.querySelector('.jobUnfinishCount');
      const b = d.querySelector('.posCatalog_sbar');
      const n = d.querySelector('.posCatalog_name');
      return {
        id: d.id ? d.id.replace(/^cur/, '') : '',
        no: b ? b.textContent.trim() : '',
        name: n ? (n.title || n.textContent).trim() : '',
        left: c ? +c.value : 0
      };
    });
  }
  function unfinished() {
    return readCatalog().filter(x => x.left > 0 && x.id);
  }
  function catalogLeft(id) {
    const d = document.querySelector('#cur' + id);
    if (!d) return 0;
    const c = d.querySelector('.jobUnfinishCount');
    return c ? +c.value : 0;
  }
  function goChapter(id) {
    const el = document.querySelector('#cur' + id + ' .posCatalog_name');
    if (!el) return false;
    el.click();
    return true;
  }

  /* ---------------- 视频 iframe ---------------- */
  function cardsDoc() {
    try { return document.getElementById('iframe').contentDocument; } catch (e) { return null; }
  }
  function framesInCards() {
    const d = cardsDoc(); if (!d) return [];
    return Array.from(d.querySelectorAll('iframe.ans-attach-online')).map(f => {
      const cls = String(f.className || '');
      const type = /insertvideo/.test(cls) ? 'video' : (/insertdoc|pdf|ppt/i.test(cls) ? 'doc' : 'other');
      return { f, type, cls };
    });
  }
  function currentAtt() {
    const list = framesInCards();
    if (!list.length) return null;
    const i = Math.min(S.attIdx || 0, list.length - 1);
    return list[i];
  }
  function videoWin() {
    const a = currentAtt();
    const f = (a && a.type === 'video') ? a.f : (() => {
      const d = cardsDoc(); return d && d.querySelector('iframe.ans-insertvideo-online');
    })();
    if (!f) return null;
    try {
      const w = f.contentWindow;
      if (!w || !w.document || !w.document.documentElement) return null;
      return w;
    } catch (e) { return null; }
  }

  function attach(w) {
    const v = w.document.querySelector('video');
    if (!v) return false;
    let h = w.__cxh;
    if (!h) {
      h = w.__cxh = { allow: false, ended: false, qzEl: null, contEl: null, answered: false, tFree: 0 };
      const op = v.pause.bind(v);
      h.op = op;
      try {
        v.pause = function () { if (h.allow) return op(); };
      } catch (e) { }
      v.addEventListener('ended', () => { h.ended = true; log('视频结束'); });
    } else {
      clearInterval(h.timer);
      h.allow = false; h.qzEl = null; h.contEl = null; h.answered = false; h.tFree = 0; h.ended = v.ended;
    }
    h.timer = setInterval(() => {
      if (!S.running || w.__cxh !== h) return;
      if (!h.allow && v.paused && !v.ended && v.readyState >= 2) {
        v.muted = CFG.mute;
        try { v.play(); } catch (e) { }
        h.tries = (h.tries || 0) + 1;
        if (h.tries === 8) log('自动播放被浏览器拦截，请点一下视频');
      } else if (!v.paused) { h.tries = 0; }
      if (Math.abs(v.playbackRate - CFG.rate) > 0.01) { try { v.playbackRate = CFG.rate; } catch (e) { } }
    }, 500);
    v.muted = CFG.mute;
    try { v.play(); } catch (e) { }
    try { v.playbackRate = CFG.rate; } catch (e) { }
    return true;
  }

  /* ---------------- 答题 ---------------- */
  function pickLetters(content, reasoning, opts, type) {
    const letters = (opts || []).map(o => {
      const m = String(o).match(/^\s*([A-H])[、.,，:：\s]/);
      return m ? m[1] : null;
    }).filter(Boolean);
    const valid = letters.length ? letters : ['A', 'B', 'C', 'D'];

    const clean = (content || '').replace(/\s/g, '').toUpperCase();
    if (clean) {
      const found = valid.filter(L => clean.includes(L));
      if (found.length) return (type === '多选' ? found.sort() : [found[0]]).join(',');
    }
    const all = (content || '') + ' ' + (reasoning || '');
    const m = all.match(/(?:答案|正确选项|应选|选)\s*[:：]?\s*([A-H](?:\s*[,，、]\s*[A-H])*)/);
    if (m) {
      const ls = m[1].toUpperCase().match(/[A-H]/g) || [];
      return (type === '多选' ? ls.sort() : [ls[0]]).join(',');
    }
    return null;
  }

  function buildPrompt(q) {
    return [
      '你是在线课程单项选择题/多项选择题答题器，学科为中国近现代史纲要。',
      '根据题目和选项选出正确答案。',
      '只输出选项字母；多选题按字母顺序、用英文逗号分隔（例如 A,C）；不要输出解释或其他文字。',
      '',
      '题型：' + (q.type || '单选'),
      '题目：' + (q.text || ''),
      '选项：',
      (q.opts || []).join('\n')
    ].join('\n');
  }

  function callModel(q) {
    const body = JSON.stringify({
      model: CFG.api.model,
      messages: [
        { role: 'system', content: '你是严谨的中国近现代史答题助手。只输出选项字母。' },
        { role: 'user', content: buildPrompt(q) }
      ],
      max_tokens: CFG.api.maxTokens,
      temperature: CFG.api.temperature,
      stream: false
    });
    const url = CFG.api.baseURL.replace(/\/+$/, '') + '/chat/completions';
    const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + CFG.api.key };

    // 优先用 GM_xmlhttpRequest，彻底绕开跨域
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'POST', url, headers, data: body,
          timeout: CFG.api.timeoutMs,
          onload: r => {
            try {
              const j = JSON.parse(r.responseText);
              const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
              resolve(pickLetters(msg.content || '', msg.reasoning || '', q.opts, q.type));
            } catch (e) { reject(e); }
          },
          onerror: () => reject(new Error('network')),
          ontimeout: () => reject(new Error('timeout'))
        });
      });
    }
    // 退化为 fetch（DeepSeek 允许跨域）
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), CFG.api.timeoutMs);
    return fetch(url, { method: 'POST', headers, body, signal: ctl.signal })
      .then(r => r.json())
      .then(j => {
        const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
        return pickLetters(msg.content || '', msg.reasoning || '', q.opts, q.type);
      })
      .finally(() => clearTimeout(timer));
  }

  function submitAnswer(ans) {
    const p = S.pending;
    if (!p) return false;
    const w = videoWin(); if (!w) return false;
    const q = w.document.querySelector('.ans-videoquiz');
    if (!q) { S.pending = null; return false; }
    const want = String(ans || '').toUpperCase().replace(/[^A-H]/g, '').split('').filter(Boolean);
    if (!want.length) return false;

    const lis = Array.from(q.querySelectorAll('.ans-videoquiz-opt'));
    lis.forEach((li, idx) => {
      const inp = li.querySelector('input'); if (!inp) return;
      const L = p.letters[idx] || '';
      const should = want.indexOf(L) >= 0;
      if (inp.checked !== should) {
        const lb = li.querySelector('label');
        try { (lb || inp).click(); } catch (e) { }
      }
      if (inp.checked !== should && should) {
        inp.checked = true;
        try { inp.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { }
      }
    });
    if (w.__cxh) w.__cxh.answered = true;
    try { q.querySelector('.ans-videoquiz-submit').click(); } catch (e) { return false; }

    S.qlog.push({ t: new Date().toTimeString().slice(0, 5), q: p.text.slice(0, 40), ans: want.join(',') });
    if (S.qlog.length > 30) S.qlog.shift();
    log('已答 ' + want.join(',') + '：' + p.text.slice(0, 24));
    save();
    return true;
  }

  function solveQuiz(w, q) {
    if (S.solving) return;
    const opts = [];
    const letters = [];
    Array.from(q.querySelectorAll('.ans-videoquiz-opt')).forEach(li => {
      const t = li.innerText.replace(/\s+/g, ' ').trim();
      opts.push(t);
      const m = t.match(/^([A-H])/);
      letters.push(m ? m[1] : '');
    });
    const type = q.querySelector('input[type="checkbox"]') ? '多选' : '单选';
    const ttl = q.querySelector('.tkTopic_title');
    const qtext = q.querySelector('.tkItem_title');
    const text = (ttl ? ttl.innerText.trim() + ' ' : '') +
      (qtext ? qtext.innerText.trim() : q.innerText.replace(/\s+/g, ' ').trim().slice(0, 200));
    const p = { type, text, opts, letters };
    S.pending = p;

    if (CFG.answerMode !== 'api' || !CFG.api.key) { log('弹题待答（未启用 API）'); return; }

    S.solving = true;
    log('弹题：' + text.slice(4, 30));
    callModel(p)
      .then(ans => {
        S.solving = false;
        if (ans) { S.pending = p; submitAnswer(ans); }
        else log('模型未给出答案');
      })
      .catch(e => { S.solving = false; log('接口失败：' + String(e.message || e).slice(0, 30)); });
  }

  function checkQuiz(w) {
    const d = w.document, h = w.__cxh;
    if (!h) { try { attach(w); } catch (e) { } return; }
    const q = d.querySelector('.ans-videoquiz');
    const cont = d.querySelector('.ans-videoquiz-continue');
    const qv = q && q.offsetHeight > 0;
    const cv = cont && cont.offsetHeight > 0;

    if (cv && h.answered && h.contEl !== cont) {
      h.contEl = cont;
      try { cont.click(); } catch (e) { }
      h.allow = false; h.qzEl = null; h.answered = false;
      S.pending = null;
      log('继续播放');
      return;
    }
    if (qv && h.qzEl !== q) {
      h.qzEl = q;
      h.allow = true;
      try { h.op(); } catch (e) { }
      solveQuiz(w, q);
      return;
    }
    if (!qv && !cv && h.qzEl) {
      h.qzEl = null; h.allow = false; S.pending = null;
    }
  }

  /* ---------------- 综合测试题 ---------------- */
  function testDoc() {
    const d = cardsDoc(); if (!d) return null;
    const f1 = Array.from(d.querySelectorAll('iframe')).find(x => (x.src || '').includes('/work/'));
    if (!f1) return null;
    const f2 = f1.contentDocument && f1.contentDocument.getElementById('frame_content');
    if (!f2) return null;
    try { return f2.contentDocument; } catch (e) { return null; }
  }

  // 没有原生 input 时，按“A、xxx”这种文字找可点击的选项节点
  function optionNodes(qEl) {
    const isOpt = el => {
      const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
      return /^[A-H]\s*[、.．)）]/.test(t) && t.length < 300;
    };
    const collect = root => Array.from(root.querySelectorAll('li,label,a,div,span')).filter(isOpt);
    let list = collect(qEl);
    if (!list.length) {
      let n = qEl.nextElementSibling, guard = 0;
      while (n && guard++ < 3 && !(n.classList && n.classList.contains('TiMu'))) {
        list = collect(n);
        if (list.length) break;
        n = n.nextElementSibling;
      }
    }
    // 只保留最内层：剔除包含其它候选的节点
    return list.filter(el => !list.some(o => o !== el && el.contains(o)));
  }

  // 找某道题的可选项 input：先在自己内部找，再找后面的兄弟容器（有些结构 ul 和 .TiMu 平级）
  function optionInputs(qEl) {
    const sel = 'input[type="radio"],input[type="checkbox"]';
    let ins = Array.from(qEl.querySelectorAll(sel));
    if (ins.length) return ins;
    let n = qEl.nextElementSibling, guard = 0;
    while (n && guard++ < 3) {
      if (n.classList && n.classList.contains('TiMu')) break;
      const x = Array.from(n.querySelectorAll(sel));
      if (x.length) return x;
      n = n.nextElementSibling;
    }
    return [];
  }

  // 把题干元素下的所有可选项找出来（不依赖 li，兼容各种结构）
  function optionsOf(qEl) {
    const ins = optionInputs(qEl);
    return ins.map((inp, idx) => {
      let letter = String(inp.value || '').trim().toUpperCase();
      if (!/^[A-H]$/.test(letter)) {
        const host = inp.closest('li') || inp.parentElement || inp;
        const txt = (host.innerText || '').replace(/\s+/g, ' ');
        const m = txt.match(/^\s*([A-H])\s*[、.．)）:：]/);
        letter = m ? m[1] : String.fromCharCode(65 + idx);
      }
      return { inp, letter, host: inp.closest('li') || inp.parentElement };
    });
  }

  // 可靠地勾选/取消一个选项
  function setOption(item, should) {
    const { inp, host } = item;
    if (!inp) return false;
    if (inp.checked === should) return true;
    try { inp.click(); } catch (e) { }
    if (inp.checked !== should && host) {
      const lab = host.querySelector('label');
      if (lab) { try { lab.click(); } catch (e) { } }
      if (inp.checked !== should) {
        // 有些控件是 li 上的代理元素
        const proxy = host.querySelector('i,span,a');
        if (proxy) { try { proxy.click(); } catch (e) { } }
      }
    }
    if (inp.checked !== should && should) {
      inp.checked = true;
      try { inp.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { }
      try { inp.dispatchEvent(new Event('click', { bubbles: true })); } catch (e) { }
    }
    return inp.checked === should;
  }

  // 超星作业/测验的真实结构：<li qid="..." onclick="addMultipleChoice(this)">
  //   <span data="A">A</span> ... 选中后 span 会加 check_answer_dx，隐藏域 answer{qid} 写入答案
  function optionLis(qEl) {
    return Array.from(qEl.querySelectorAll('li[qid]')).map((li, idx) => {
      const sp = li.querySelector('[data]');
      let letter = sp ? String(sp.getAttribute('data') || '').toUpperCase() : '';
      if (!/^[A-H]$/.test(letter)) letter = String.fromCharCode(65 + idx);
      return { li, letter, span: sp, qid: li.getAttribute('qid') || '' };
    });
  }

  function isOptionOn(it, td) {
    if (it.span && /check_answer/.test(it.span.className || '')) return true;
    if (/check_answer|checked|active|selected/.test(it.li.className || '')) return true;
    if (it.qid) {
      const inp = td.querySelector('input[name="answer' + it.qid + '"]');
      if (inp) return (inp.value || '').toUpperCase().indexOf(it.letter) >= 0;
    }
    return false;
  }

  function clickOption(it) {
    try { it.li.click(); } catch (e) { }
    if (isOptionOn(it, it.li.ownerDocument)) return true;
    // 兜底：直接调用 onclick 里写的那个函数（有些实现 synthetic click 不触发内联处理器）
    const code = it.li.getAttribute('onclick') || '';
    const m = code.match(/^\s*([A-Za-z_$][\w$]*)\s*\(/);
    if (m) {
      const fn = it.li.ownerDocument.defaultView[m[1]];
      if (typeof fn === 'function') { try { fn(it.li); } catch (e) { } }
    }
    return isOptionOn(it, it.li.ownerDocument);
  }

  function fillAnswer(qEl, letters) {
    const td = qEl.ownerDocument;

    // 1) 超星真实的 li[qid] 结构
    const lis = optionLis(qEl);
    if (lis.length) {
      lis.forEach(it => {
        const should = letters.indexOf(it.letter) >= 0;
        if (isOptionOn(it, td) !== should) clickOption(it);
      });
      return lis.filter(it => isOptionOn(it, td)).length;
    }

    // 2) 原生单/复选框
    const items = optionsOf(qEl);
    if (items.length) {
      items.forEach(it => setOption(it, letters.indexOf(it.letter) >= 0));
      let live = optionInputs(qEl);
      return live.filter(i => i.checked).length;
    }

    // 3) 最后兜底：按“A、xxx”文字点击
    const nodes = optionNodes(qEl);
    if (!nodes.length) return 0;
    let ok = 0;
    nodes.forEach(el => {
      const m = (el.innerText || '').trim().match(/^([A-H])/);
      if (!m) return;
      const should = letters.indexOf(m[1]) >= 0;
      const on = /active|checked|selected|cur|hover/i.test(el.className || '');
      if (on !== should) { try { el.click(); } catch (e) { } }
      if (should) ok++;
    });
    return ok;
  }

  function parseTestQuestions(td) {
    return Array.from(td.querySelectorAll('.TiMu')).map(el => {
      const t = el.querySelector('.Zy_TItle');
      const stem = (t ? t.innerText : el.innerText).replace(/\s+/g, ' ').trim();
      const type = /多选题/.test(stem) ? '多选' : (/判断题/.test(stem) ? '判断' : '单选');
      const opts = optionLis(el).map(it => {
        const a = it.li.querySelector('a');
        const body = (a ? a.innerText : it.li.innerText).replace(/\s+/g, ' ').trim();
        return it.letter + '、' + body;
      });
      return { el, stem, type, opts };
    });
  }

  // 说明：题干有字体反爬，文本层是乱码，只能让模型结合选项推断
  async function runTest(td) {
    const total = td.querySelectorAll('.TiMu').length;
    const startAt = Math.min(S.testIdx || 0, total);
    S.stuck = null;
    log('测试题 ' + total + ' 道，从第 ' + (startAt + 1) + ' 题开始');
    let filled = 0;
    for (let i = startAt; i < total; i++) {
      S.testIdx = i;
      const q = parseTestQuestions(td)[i];
      if (!q) { stuckAt(i, '节点消失'); return; }
      if (!q.opts.length) { stuckAt(i, '找不到选项'); return; }
      let letters = null, why = null;
      try {
        const ans = await callModel({ type: q.type, text: q.stem, opts: q.opts });
        if (!ans) why = '模型无答案';
        else letters = ans.replace(/[^A-H]/g, '').split('');
      } catch (e) { why = '接口失败：' + String(e.message || e).slice(0, 18); }
      if (why) { stuckAt(i, why); return; }

      const n = fillAnswer(q.el, letters);
      if (n <= 0) { stuckAt(i, '勾选失败'); return; }
      filled++;
      S.testIdx = i + 1;
      log('题' + (i + 1) + ' → ' + letters.join(','));
      await sleep(700);
    }
    S.testIdx = 0;
    finishTest(td, filled);
  }

  // 遍历所有相关文档（主页面 / cards / work / frame_content），确认弹窗可能在任何一层
  function allDocs() {
    const list = [document];
    try {
      const cards = document.getElementById('iframe') && document.getElementById('iframe').contentDocument;
      if (cards) {
        list.push(cards);
        const wf = Array.from(cards.querySelectorAll('iframe')).find(x => (x.src || '').includes('/work/'));
        if (wf && wf.contentDocument) {
          list.push(wf.contentDocument);
          const fc = wf.contentDocument.getElementById('frame_content');
          if (fc && fc.contentDocument) list.push(fc.contentDocument);
        }
      }
    } catch (e) { }
    return list;
  }

  // 点掉“确认提交？”弹窗
  function clickConfirm() {
    const words = /^(提交|确定|确认|是|继续提交)$/;
    for (const d of allDocs()) {
      const cands = Array.from(d.querySelectorAll('a,button,input[type="button"],span'));
      for (const el of cands) {
        const t = String(el.innerText || el.value || '').trim();
        if (!words.test(t)) continue;
        if (!el.offsetHeight) continue;
        if (el.classList && el.classList.contains('btnSubmit')) continue;
        if (el.closest && el.closest('.btnSubmit')) continue;
        try { el.click(); return true; } catch (e) { }
      }
    }
    return false;
  }

  // 统一收尾：自动提交 or 等用户手动确认
  function finishTest(td, filled) {
    if (!filled) { log('没有填上任何题，未提交'); return; }
    const btn = td.querySelector('.btnSubmit');
    if (!btn) { log('找不到提交按钮'); return; }

    if (CFG.autoSubmit || CFG.testMode === 'auto') {
      btn.click();
      log('已点提交，处理确认弹窗');
      let tries = 0;
      const timer = setInterval(() => {
        tries++;
        if (clickConfirm()) {
          clearInterval(timer);
          log('已确认提交');
        } else if (tries > 20) {
          clearInterval(timer);
          log('没找到确认按钮，请手动点一下');
        }
      }, 400);
    } else {
      S.submitReady = true;
      log('已填 ' + filled + ' 道，检查后点面板「提交」');
      panel.render();
    }
  }

  /* ---------------- 截图 + 多模态（解决题干字体反爬） ---------------- */
  function absRect(el, win) {
    let left = 0, top = 0, w = win;
    let node = el;
    let r = node.getBoundingClientRect();
    left += r.left; top += r.top;
    while (w && w !== window) {
      const fe = w.frameElement;
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      left += fr.left; top += fr.top;
      w = w.parent;
    }
    return { x: left, y: top, w: r.width, h: r.height };
  }

  function capture() {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: 'capture' }, resp => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!resp || !resp.ok) {
            const msg = (resp && resp.err) || 'capture failed';
            if (/permission|activeTab|not allowed|cannot|denied/i.test(msg)) {
              return reject(new Error('截图被拒，请点一下扩展图标授权'));
            }
            return reject(new Error(msg));
          }
          resolve(resp.dataUrl);
        });
      } catch (e) { reject(e); }
    });
  }

  function cropDataUrl(dataUrl, rect, pad) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const sx = img.width / window.innerWidth;
        const sy = img.height / window.innerHeight;
        const x = Math.max(0, (rect.x - pad) * sx);
        const y = Math.max(0, (rect.y - pad) * sy);
        const w = Math.min(img.width - x, (rect.w + pad * 2) * sx);
        const h = Math.min(img.height - y, (rect.h + pad * 2) * sy);
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w));
        c.height = Math.max(1, Math.round(h));
        const ctx = c.getContext('2d');
        ctx.drawImage(img, x, y, w, h, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.9));
      };
      img.onerror = () => reject(new Error('image decode failed'));
      img.src = dataUrl;
    });
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function shotOf(el, waitMs) {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    await sleep(waitMs || 600);
    const rect = absRect(el, el.ownerDocument.defaultView);
    const full = await capture();
    return cropDataUrl(full, rect, 8);
  }

  async function callVision(imageDataUrl) {
    const body = JSON.stringify({
      model: CFG.api.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '这是一道在线课程的选择题截图。请仔细阅读题干和选项，选出正确答案。只输出选项字母；多选题按字母顺序用英文逗号分隔（例如 A,C）；不要解释。' },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      }],
      max_tokens: Math.max(1200, CFG.api.maxTokens || 0),
      temperature: 0
    });
    const url = CFG.api.baseURL.replace(/\/+$/, '') + '/chat/completions';
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), CFG.api.timeoutMs || 60000);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + CFG.api.key },
        body, signal: ctl.signal
      });
      const j = await r.json();
      const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
      const isMulti = /[,，、]/.test(msg.content || '');
      return pickLetters(msg.content || '', msg.reasoning_content || '', ['A、', 'B、', 'C、', 'D、', 'E、', 'F、'], isMulti ? '多选' : '单选');
    } finally { clearTimeout(timer); }
  }

  // 失败即停：不翻页、不滚动，等用户点「继续」后从这题重试
  function stuckAt(i, why) {
    S.stuck = i;
    S.paused = true;
    log('题' + (i + 1) + ' ' + why + '，停在原地等你点「继续」');
    if (panel.el) {
      const b = panel.el.querySelector('#cxh-toggle');
      if (b) b.textContent = '继续';
    }
    panel.render();
  }

  async function runTestByShot(td) {
    const total = td.querySelectorAll('.TiMu').length;
    const startAt = Math.min(S.testIdx || 0, total);
    S.stuck = null;
    log('测试题 ' + total + ' 道，从第 ' + (startAt + 1) + ' 题开始');
    let filled = 0;

    for (let i = startAt; i < total; i++) {
      S.testIdx = i;
      const q = Array.from(td.querySelectorAll('.TiMu'))[i];
      if (!q) { stuckAt(i, '节点消失'); return; }

      let letters = null, why = null;
      try {
        const shot = await shotOf(q, 650);
        const ans = await callVision(shot);
        if (!ans) why = '未识别出答案';
        else letters = ans.replace(/[^A-H]/g, '').split('');
      } catch (e) {
        why = '截图/识别失败：' + String(e.message || e).slice(0, 20);
      }
      if (why) { stuckAt(i, why); return; }

      let ok = 0;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        const cur = Array.from(td.querySelectorAll('.TiMu'))[i] || q;
        ok = fillAnswer(cur, letters);
        if (!ok) await sleep(450);
      }
      if (!ok) { stuckAt(i, '勾选失败'); return; }

      filled++;
      S.testIdx = i + 1;
      log('题' + (i + 1) + ' → ' + letters.join(','));
      await sleep(700);
    }

    S.testIdx = 0;
    finishTest(td, filled);
  }

  function moreAtts() {
    return (S.attIdx || 0) + 1 < framesInCards().length;
  }

  function nudgeDoc(a) {
    try { a.f.scrollIntoView({ block: 'end' }); } catch (e) { }
    try {
      const w = a.f.contentWindow;
      const pv = w.document.getElementById('panView');
      const idoc = pv && pv.contentDocument;
      if (idoc) {
        const sc = idoc.scrollingElement || idoc.documentElement || idoc.body;
        if (sc) sc.scrollTop = Math.min(sc.scrollHeight, sc.scrollTop + sc.clientHeight * 0.9);
        try { idoc.defaultView.scrollBy(0, idoc.defaultView.innerHeight * 0.9); } catch (e) { }
      }
      try { w.scrollBy(0, w.innerHeight * 0.9); } catch (e) { }
    } catch (e) { }
  }

  /* ---------------- 主循环 ---------------- */
  function tickInner() {
    if (!S.running || S.paused) return;
    const it = S.items[S.i];
    if (!it) {
      const left = unfinished();
      if (left.length && (S.pass || 0) < 1) {
        S.pass = (S.pass || 0) + 1;
        S.items = left; S.i = 0; S.phase = 'idle';
        log('发现 ' + left.length + ' 个新的待完成任务点，继续');
        return;
      }
      finish('全部完成');
      return;
    }

    // 跟随用户手动切换章节：只在“当前激活项发生变化”时才算，避免刚打开页面就误判
    if (S.phase === 'playing' || S.phase === 'test') {
      const actEl = document.querySelector('div.posCatalog_select.posCatalog_active');
      const actId = actEl ? actEl.id.replace(/^cur/, '') : '';
      if (actId) {
        if (S.lastActiveId && S.lastActiveId !== actId) {
          const idx = S.items.findIndex(x => x.id === actId);
          if (idx >= 0) {
            S.i = idx; S.phase = 'idle'; S.pending = null; S.quiz = null;
            log('跟随手动切换 → ' + S.items[idx].no);
          } else {
            S.paused = true;
            log('检测到手动切换（不在队列），已暂停');
            if (panel.el) {
              const b = panel.el.querySelector('#cxh-toggle');
              if (b) b.textContent = '继续';
            }
          }
          S.lastActiveId = actId;
          return;
        }
        S.lastActiveId = actId;
      }
    }

    if (S.phase === 'idle') {
      const act = document.querySelector('div.posCatalog_select.posCatalog_active');
      const curId = act ? act.id.replace(/^cur/, '') : '';
      S.phase = 'loading'; S.t0 = Date.now(); S.ct = 0; S.dur = 0; S.pending = null; S.retry = 0;
      // 换章节才重置附件序号；同一章节内的多个任务点要连续处理
      if (S.curChapter !== it.id) {
        S.curChapter = it.id; S.attIdx = 0; S.docStart = 0; S.docScroll = 0;
        S.leftBefore = catalogLeft(it.id);
      }

      if (/测试题|测试|考试/.test(it.name)) {
        if (CFG.testMode === 'off') { S.skipped.push(it.no); log('跳过测试 ' + it.no); next(); return; }
        if (curId !== it.id && !goChapter(it.id)) { S.skipped.push(it.no); next(); return; }
        S.phase = 'test'; S.testStarted = false; S.testIdx = 0; S.stuck = null;
        log('进入测试 ' + it.no);
        return;
      }

      // 已经完成的任务点直接跳过，不进去等
      if (catalogLeft(it.id) === 0) {
        S.done.push(it.no);
        log('已完成，跳过 ' + it.no);
        save();
        next();
        return;
      }
      if (curId !== it.id) {
        if (!goChapter(it.id)) { S.skipped.push(it.no); next(); return; }
      }
      const n = framesInCards().length;
      log('进入 ' + it.no + ' ' + it.name.slice(0, 12) + (n > 1 ? '（' + n + ' 个任务点）' : ''));
      return;
    }

    if (S.phase === 'loading') {
      // 进来就发现已经完成：立刻走
      if (catalogLeft(it.id) === 0) {
        S.done.push(it.no);
        log('已完成，跳过 ' + it.no);
        save();
        next();
        return;
      }
      if (!framesInCards().length && Date.now() - S.t0 > 8000) {
        S.skipped.push(it.no);
        log('本章没有可处理的任务点 ' + it.no);
        next();
        return;
      }
      const a = currentAtt();
      if (a && a.type === 'doc') {
        S.phase = 'doc'; S.docStart = Date.now(); S.docScroll = 0;
        try { a.f.scrollIntoView({ block: 'center' }); } catch (e) { }
        log('文档任务点，开始浏览');
        return;
      }
      const w = videoWin();
      if (w && w.document.querySelector('video')) {
        if (attach(w)) { S.phase = 'playing'; S.lastCt = -1; S.lastT = Date.now(); }
        return;
      }
      if (Date.now() - S.t0 > 25000) {
        if (moreAtts()) { S.attIdx++; S.phase = 'idle'; log('附件无内容，跳到下一个'); return; }
        S.skipped.push(it.no); log('无视频 ' + it.no); next();
      }
      return;
    }

    if (S.phase === 'doc') {
      const a = currentAtt();
      if (!a || a.type !== 'doc') { S.phase = 'verify'; S.t1 = Date.now(); return; }
      // 任务点已经记上就不用等满，立刻进入校验
      const leftNow = catalogLeft(it.id);
      if (S.leftBefore != null && leftNow < S.leftBefore) {
        S.docStart = 0; S.docScroll = 0;
        S.phase = 'verify'; S.t1 = Date.now();
        log('文档任务点已完成');
        return;
      }
      if (Date.now() - (S.docScroll || 0) > 3000) {
        S.docScroll = Date.now();
        nudgeDoc(a);
      }
      if (Date.now() - S.docStart > (CFG.docWaitSec || 30) * 1000) {
        S.docStart = 0; S.docScroll = 0;
        S.phase = 'verify'; S.t1 = Date.now();
        log('文档浏览结束，校验任务点');
      }
      return;
    }

    if (S.phase === 'test') {
      const td = testDoc();
      if (!td || !td.querySelector('.TiMu')) {
        if (Date.now() - S.t0 > 30000) { S.skipped.push(it.no); log('测试未加载 ' + it.no); next(); }
        return;
      }
      if (!S.testStarted) {
        S.testStarted = true;
        const runner = (CFG.testMode === 'shot') ? runTestByShot : runTest;
        runner(td).then(() => {
          S.testStarted = false;
          if (S.stuck !== null && S.stuck !== undefined) { panel.render(); return; }
          S.phase = 'verify'; S.t1 = Date.now();
        }).catch(e => {
          S.testStarted = false;
          if (S.stuck !== null && S.stuck !== undefined) return;
          log('测试异常');
          S.phase = 'verify'; S.t1 = Date.now();
        });
      }
      return;
    }

    if (S.phase === 'playing') {
      const w = videoWin();
      if (!w) return;
      const v = w.document.querySelector('video');
      if (!v) return;
      if (!w.__cxh) { try { attach(w); } catch (e) { } return; }
      S.ct = v.currentTime; S.dur = v.duration || 0;

      if (v.currentTime === S.lastCt) {
        if (Date.now() - S.lastT > CFG.stallTimeoutMs) {
          S.retry++;
          if (S.retry <= CFG.maxRetry) { S.lastT = Date.now(); S.phase = 'idle'; log('卡顿重试 ' + it.no); }
          else { S.failed.push(it.no); log('放弃 ' + it.no); next(); }
          return;
        }
      } else { S.lastCt = v.currentTime; S.lastT = Date.now(); }

      if (w.__cxh && w.__cxh.ended) { S.phase = 'verify'; S.t1 = Date.now(); return; }
      checkQuiz(w);
      return;
    }

    if (S.phase === 'verify') {
      const left = catalogLeft(it.id);
      const dt = Date.now() - S.t1;
      if (S.leftBefore == null) S.leftBefore = left;

      // 任务点一减少就立刻处理，不等固定时间
      if (left < S.leftBefore) {
        if (left === 0) { S.done.push(it.no); log('✓ ' + it.no); save(); next(); return; }
        if (moreAtts()) {
          S.attIdx = (S.attIdx || 0) + 1;
          S.leftBefore = left;
          S.phase = 'idle';
          log('本章还有 ' + left + ' 个任务点，继续第 ' + (S.attIdx + 1) + ' 个附件');
          return;
        }
      }

      if (dt > 20000) {
        if (left === 0) { S.done.push(it.no); log('✓ ' + it.no); save(); next(); return; }
        if (moreAtts()) {
          S.attIdx = (S.attIdx || 0) + 1;
          S.leftBefore = left;
          S.phase = 'idle';
          log('本章还有任务点，继续第 ' + (S.attIdx + 1) + ' 个');
          return;
        }
        S.failed = S.failed || [];
        S.failed.push(it.no);
        log('未记上 ' + it.no);
        save();
        next();
      }
    }
  }

  function next() {
    S.i++;
    S.phase = 'idle';
    S.pending = null;
    save();
    panel.render();
  }

  function finish(msg) {
    S.running = false;
    S.finished = true;
    const mins = Math.max(1, Math.round((Date.now() - S.startedAt) / 60000));
    const failed = (S.failed || []).length;
    const line = msg + '：完成 ' + S.done.length + ' ｜ 跳过 ' + S.skipped.length + ' ｜ 失败 ' + failed + ' ｜ 用时 ' + mins + ' 分钟';
    log(line);
    if (failed) log('未记上：' + (S.failed || []).join('、'));
    panel.render();
  }

  // tick 外层兜底：任何异常都不让主循环停摆
  function tick() {
    try { tickInner(); }
    catch (e) { try { log('异常：' + (e && e.message ? e.message : e)); } catch (_) { } }
  }

  /* ---------------- 悬浮面板 ---------------- */
  function copyText(t) {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { }
    ta.remove();
    if (!ok) { try { navigator.clipboard.writeText(t); ok = true; } catch (e) { } }
    return ok;
  }

  function diagReport() {
    const td = testDoc();
    if (!td) return '当前页面不是测试页';
    const qs = Array.from(td.querySelectorAll('.TiMu'));
    const types = {};
    Array.from(td.querySelectorAll('input')).forEach(i => { types[i.type] = (types[i.type] || 0) + 1; });
    const q0 = qs[0];
    return [
      'VERSION ' + VERSION,
      'TiMu=' + qs.length,
      'inputs=' + JSON.stringify(types),
      '--- 第一题 ---',
      q0 ? q0.outerHTML.replace(/\s+/g, ' ').slice(0, 2000) : '(none)',
      '--- 第一题父级 ---',
      (q0 && q0.parentElement) ? q0.parentElement.outerHTML.replace(/\s+/g, ' ').slice(0, 1200) : ''
    ].join('\n');
  }

  const panel = {
    el: null,
    init() {
      if (!CFG.panel) return;
      const box = document.createElement('div');
      box.id = 'cxh-panel';
      box.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
        'width:280px', 'background:rgba(20,22,28,.94)', 'color:#e8eaed',
        'font:12px/1.6 -apple-system,Segoe UI,Microsoft YaHei,sans-serif',
        'border-radius:10px', 'padding:10px 12px', 'box-shadow:0 6px 24px rgba(0,0,0,.4)',
        'backdrop-filter:blur(6px)'
      ].join(';');
      box.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
          <b style="font-size:12px">超星助手 <span style="opacity:.5;font-weight:400">v${VERSION}</span></b>
          <span id="cxh-close" style="cursor:pointer;opacity:.6">✕</span>
        </div>
        <div id="cxh-body" style="opacity:.9"></div>
        <div style="display:flex;gap:6px;margin-top:8px">
          <button id="cxh-toggle" style="flex:1;cursor:pointer;border:0;border-radius:6px;padding:5px 0;background:#3b82f6;color:#fff">暂停</button>
          <button id="cxh-submit" style="display:none;cursor:pointer;border:0;border-radius:6px;padding:5px 10px;background:#16a34a;color:#fff">提交答卷</button>
          <button id="cxh-reset" style="cursor:pointer;border:0;border-radius:6px;padding:5px 8px;background:#374151;color:#ddd">重置</button>
          <button id="cxh-diag" style="cursor:pointer;border:0;border-radius:6px;padding:5px 8px;background:#4b5563;color:#ddd">自检</button>
        </div>`;
      document.body.appendChild(box);
      this.el = box;
      box.querySelector('#cxh-close').onclick = () => box.remove();
      box.querySelector('#cxh-submit').onclick = () => {
        const td = testDoc();
        if (!td) { log('找不到答卷页面'); return; }
        const btn = td.querySelector('.btnSubmit');
        if (!btn) { log('找不到提交按钮'); return; }
        btn.click();
        log('已点提交，处理确认弹窗');
        S.submitReady = false;
        let tries = 0;
        const timer = setInterval(() => {
          tries++;
          if (clickConfirm()) { clearInterval(timer); log('已确认提交'); }
          else if (tries > 20) { clearInterval(timer); log('没找到确认按钮，请手动点'); }
        }, 400);
        panel.render();
      };
      box.querySelector('#cxh-toggle').onclick = () => {
        S.paused = !S.paused;
        box.querySelector('#cxh-toggle').textContent = S.paused ? '继续' : '暂停';
        log(S.paused ? '已暂停' : '已继续');
      };
      box.querySelector('#cxh-diag').onclick = () => {
        const ok = copyText(diagReport());
        log(ok ? '自检信息已复制，粘贴发给开发者' : '复制失败，请手动截图');
      };
      box.querySelector('#cxh-reset').onclick = () => {
        clearState();
        S.i = 0; S.done = []; S.skipped = []; S.failed = []; S.phase = 'idle';
        S.items = unfinished();
        log('已重置进度');
        panel.render();
      };
      this.render();
    },
    render() {
      if (!this.el) return;
      const it = S.items[S.i];
      const pct = it && S.dur ? Math.min(100, Math.round(S.ct / S.dur * 100)) : 0;
      const sub = this.el.querySelector('#cxh-submit');
      if (sub) sub.style.display = S.submitReady ? '' : 'none';
      const body = this.el.querySelector('#cxh-body');
      if (S.finished) {
        const mins = Math.max(1, Math.round((Date.now() - S.startedAt) / 60000));
        body.innerHTML = `
          <div style="color:#34d399;font-weight:600">✓ 全部完成</div>
          <div>完成 ${S.done.length} ｜ 跳过 ${S.skipped.length} ｜ 失败 ${(S.failed || []).length}</div>
          <div>用时 ${mins} 分钟</div>
          <div style="margin-top:4px;max-height:90px;overflow:auto;opacity:.75;font-size:11px">
            ${logBuf.slice(-4).map(x => '· ' + x.replace(/</g, '&lt;')).join('<br>')}
          </div>`;
        return;
      }
      body.innerHTML = `
        <div>当前：<b>${it ? it.no : '—'}</b> ${it ? it.name.slice(0, 12) : ''}</div>
        <div>进度：${S.i}/${S.items.length} ｜ 完成 ${S.done.length} ｜ 跳过 ${S.skipped.length}</div>
        <div>视频：${Math.round(S.ct)}s / ${Math.round(S.dur)}s ${S.dur ? `(${pct}%)` : ''}</div>
        <div style="margin-top:4px;max-height:96px;overflow:auto;opacity:.75;font-size:11px">
          ${logBuf.slice(-5).map(x => '· ' + x.replace(/</g, '&lt;')).join('<br>')}
        </div>`;
    }
  };

  /* ---------------- 启动 ---------------- */
  function boot() {
    const todo = unfinished();
    if (!todo.length) { S.items = []; panel.init(); log('没有待完成任务点'); return; }

    S.items = todo;
    const st = load();
    if (st && st.i > 0 && st.i < todo.length) {
      S.i = st.i; S.done = st.done || []; S.skipped = st.skipped || [];
      S.failed = st.failed || []; S.qlog = st.qlog || [];
      log('断点续跑：从 ' + (todo[S.i] ? todo[S.i].no : S.i) + ' 继续');
    }
    S.running = true;
    const act0 = document.querySelector('div.posCatalog_select.posCatalog_active');
    S.lastActiveId = act0 ? act0.id.replace(/^cur/, '') : '';
    panel.init();
    setInterval(tick, 1000);
    setInterval(() => { try { panel.render(); } catch (e) { } }, 2000);
    log('开始，共 ' + todo.length + ' 个任务点');
  }

  // 先读配置，再等目录渲染出来启动
  let tries = 0;
  function startWaiting() {
    const wait = setInterval(() => {
      tries++;
      if (document.querySelectorAll('div.posCatalog_select').length) {
        clearInterval(wait);
        boot();
      } else if (tries > 40) {
        clearInterval(wait);
      }
    }, 500);
  }
  loadCfg(startWaiting);
})();
