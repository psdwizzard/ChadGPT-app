// Runs in the isolated world only while the writer is clipping this tab.
export function inspectPage() {
  const images = Array.from(document.images, (img, index) => ({
    index, src: img.currentSrc || img.src, label: img.alt.trim().slice(0, 80) || `Image ${index + 1}`,
  })).filter(img => img.src);
  return { url: location.href, title: document.title, selection: getSelection()?.toString().trim(), images };
}

export function readPage() {
  // Sunlit's clean-page reader, with text nodes as the only output format.
  const clone = document.cloneNode(true);
  clone.querySelectorAll('sunlit-reader,script,style,iframe,object,embed,form,input,button,textarea,select,noscript,svg,math,video,audio,canvas,template,[hidden],[aria-hidden="true"]').forEach(el => el.remove());
  const fallback = clone.querySelector('article,main') || clone.body;
  const fallbackText = fallback.textContent;
  let article;
  try {
    article = new Readability(clone, { charThreshold: 250, keepClasses: false, serializer: el => el }).parse();
  } catch { /* Some pages have no article structure. */ }
  if (!article?.content) return { url: location.href, text: fallbackText.trim(), title: document.title };
  const body = article.content;
  for (const el of body.querySelectorAll('p,h1,h2,h3,h4,h5,h6,div,li,br,blockquote,pre,tr')) el.after('\n\n');
  const text = body.textContent.split(/\n\s*\n/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
  return { url: location.href, text, title: article?.title || document.title };
}

export async function readImage(index, src) {
  const img = document.images[index];
  if (!img || (img.currentSrc || img.src) !== src || !img.naturalWidth) return null;
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 4000 / Math.max(img.naturalWidth, img.naturalHeight));
  canvas.width = Math.max(1, Math.floor(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.floor(img.naturalHeight * scale));
  try {
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL(), url: location.href };
  } catch {
    // Cross-site pictures can taint a canvas. Provide a crop for explicit preview instead.
    const { x, y, width, height } = img.getBoundingClientRect();
    if (x < 0 || y < 0 || !width || !height || x + width > innerWidth || y + height > innerHeight) return null;
    return { x, y, width, height, innerWidth, innerHeight, url: location.href };
  }
}

export async function visibleCrop(tab, box) {
  const active = async () => (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id === tab.id;
  if (!await active()) throw new Error('Return to the page and try again.');
  const screenshot = new Image();
  screenshot.src = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  await screenshot.decode();
  if (!await active()) throw new Error('Return to the page and try again.');
  const sx = screenshot.width / box.innerWidth, sy = screenshot.height / box.innerHeight;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(box.width * sx);
  canvas.height = Math.round(box.height * sy);
  canvas.getContext('2d').drawImage(screenshot, -box.x * sx, -box.y * sy);
  return canvas.toDataURL();
}
