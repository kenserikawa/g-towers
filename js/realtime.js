import { sb, refreshPin } from './db.js';
import { cacheAndRenderPin, removePinFromCache, getEditingId, getPinsCache } from './modal.js';
import { showToast } from './ui.js';
import { putCachedPin, deleteCachedPin } from './cache.js';

let channel = null;

export function startRealtime() {
  if (channel) return;

  channel = sb.channel('pins-realtime')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'pins' }, async function (payload) {
      const id = payload.new.id;
      const cache = getPinsCache();
      if (cache[id]) return;

      try {
        const pin = await refreshPin(id);
        cacheAndRenderPin(pin);
        putCachedPin(pin);
      } catch (err) {
        console.error('Realtime INSERT fetch failed:', err);
      }
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'pins' }, async function (payload) {
      const id = payload.new.id;

      if (getEditingId() === id) {
        showToast('This tower was updated by another user. Your edits may overwrite their changes.', 'warning', 5000);
      }

      try {
        const pin = await refreshPin(id);
        cacheAndRenderPin(pin);
        putCachedPin(pin);
      } catch (err) {
        console.error('Realtime UPDATE fetch failed:', err);
      }
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'pins' }, function (payload) {
      const id = payload.old.id;
      removePinFromCache(id);
      deleteCachedPin(id);
    })
    .subscribe();
}

export function stopRealtime() {
  if (channel) {
    sb.removeChannel(channel);
    channel = null;
  }
}
