figma.showUI(__html__, { width: 320, height: 300, title: 'PinFigma', themeColors: true });

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_SIDE = 800;
let importing = false;

const clampSize = (n, fallback) => (Number.isFinite(n) && n > 0 ? Math.min(n, 8192) : fallback);

figma.ui.onmessage = async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'resize') {
    const h = Number(msg.height);
    if (Number.isFinite(h)) figma.ui.resize(320, Math.min(600, Math.max(200, Math.ceil(h))));
    return;
  }
  if (msg.type !== 'import' || importing) return;

  importing = true;
  try {
    // Check everything coming from the plugin window before using it.
    if (msg.kind !== 'video' && msg.kind !== 'gif') throw new Error('Unknown import type.');
    const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes || []);
    if (!bytes.length) throw new Error('The file is empty.');
    if (bytes.length > MAX_BYTES) throw new Error('The file is larger than 100 MB.');

    const w = clampSize(Number(msg.width), 720);
    const h = clampSize(Number(msg.height), 1280);
    const scale = Math.min(1, MAX_SIDE / w);
    const name = String(msg.name || '').replace(/[\u0000-\u001f]/g, '').slice(0, 80);

    const rect = figma.createRectangle();
    rect.name = name || ('Pinterest ' + (msg.kind === 'video' ? 'Video' : 'GIF'));
    rect.resize(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));

    try {
      if (msg.kind === 'video') {
        const video = await figma.createVideoAsync(bytes);
        rect.fills = [{ type: 'VIDEO', videoHash: video.hash, scaleMode: 'FILL' }];
      } else {
        const image = figma.createImage(bytes);
        rect.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' }];
      }
    } catch (e) {
      rect.remove(); // don't leave an empty rectangle behind
      throw e;
    }

    const c = figma.viewport.center;
    rect.x = Math.round(c.x - rect.width / 2);
    rect.y = Math.round(c.y - rect.height / 2);
    figma.currentPage.appendChild(rect);
    figma.currentPage.selection = [rect];
    figma.viewport.scrollAndZoomIntoView([rect]);
    figma.ui.postMessage({ type: 'done' });
  } catch (e) {
    figma.ui.postMessage({ type: 'error', message: String((e && e.message) || e) });
  } finally {
    importing = false;
  }
};
