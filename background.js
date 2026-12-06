// 后台服务：负责截图（content script 里没有 chrome.tabs 权限）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'capture') return;

  const tab = sender.tab;
  if (!tab || tab.windowId === undefined) {
    sendResponse({ ok: false, err: 'no tab context' });
    return;
  }
  try {
    chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 }, dataUrl => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, err: chrome.runtime.lastError.message });
        return;
      }
      if (!dataUrl) {
        sendResponse({ ok: false, err: 'empty capture' });
        return;
      }
      sendResponse({ ok: true, dataUrl });
    });
  } catch (e) {
    sendResponse({ ok: false, err: String(e && e.message || e) });
  }
  return true; // 异步响应
});
