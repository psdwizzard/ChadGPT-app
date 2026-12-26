chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    for (const context of ['selection', 'page', 'image']) {
      chrome.contextMenus.create({ id: context, title: 'Save ' + context + ' to ChadGPT…',
        contexts: [context], documentUrlPatterns: ['http://*/*', 'https://*/*'] });
    }
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const pending = { tab: tab.id, url: tab.url, kind: info.menuItemId, at: Date.now(),
    selection: info.selectionText, src: info.srcUrl };
  await chrome.storage.session.set({ pending });
  await chrome.action.openPopup({ windowId: tab.windowId });
});
