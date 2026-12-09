(() => {
  'use strict';

  const checkedAssets = new Set(['app.js', 'push-notifications.js', 'firebase-client.js', 'first-event-onboarding.js', 'app-update.js']);
  let notice;
  let checking = false;
  let latestSignature = '';

  function assetVersions(doc) {
    const urls = [
      ...Array.from(doc.querySelectorAll('script[src]'), element => element.getAttribute('src')),
      ...Array.from(doc.querySelectorAll('link[rel="stylesheet"][href]'), element => element.getAttribute('href')),
    ];
    return urls
      .map(value => new URL(value, location.origin))
      .filter(url => url.origin === location.origin && (checkedAssets.has(url.pathname.split('/').pop()) || url.pathname.endsWith('.css')))
      .map(url => `${url.pathname}?${url.searchParams.get('v') || ''}`)
      .sort()
      .join('|');
  }

  function releaseNotes(doc) {
    const raw = doc.querySelector('meta[name="app-release-notes"]')?.content || '';
    return raw.split('|').map(note => note.trim()).filter(Boolean).slice(0, 5);
  }

  function showUpdateNotice(notes) {
    if (notice?.isConnected) return;
    notice = document.createElement('section');
    notice.className = 'app-update-notice';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');

    const copy = document.createElement('div');
    copy.className = 'app-update-copy';
    const title = document.createElement('strong');
    title.textContent = 'Ny version finns';
    const description = document.createElement('span');
    description.textContent = 'Ladda om Fordonsmappen för att använda den senaste versionen.';
    copy.append(title, description);

    const details = document.createElement('div');
    details.className = 'app-update-details';
    details.id = 'app-update-release-notes';
    details.hidden = true;
    const list = document.createElement('ul');
    for (const note of notes) {
      const item = document.createElement('li');
      item.textContent = note;
      list.append(item);
    }
    details.append(list);

    const content = document.createElement('div');
    content.className = 'app-update-content';
    content.append(copy);
    if (notes.length) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'app-update-changes';
      toggle.textContent = 'Visa ändringar';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-controls', details.id);
      toggle.addEventListener('click', () => {
        const expanded = toggle.getAttribute('aria-expanded') === 'true';
        toggle.setAttribute('aria-expanded', String(!expanded));
        toggle.textContent = expanded ? 'Visa ändringar' : 'Dölj ändringar';
        details.hidden = expanded;
      });
      content.append(toggle, details);
    }

    const actions = document.createElement('div');
    actions.className = 'app-update-actions';
    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'app-update-later';
    later.textContent = 'Senare';
    later.addEventListener('click', () => {
      try { sessionStorage.setItem('fordonsmappen.update-dismissed', latestSignature); } catch {}
      notice.remove();
    });
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'app-update-reload';
    reload.textContent = 'Ladda om';
    reload.addEventListener('click', () => location.reload());
    actions.append(later, reload);
    notice.append(content, actions);
    document.body.append(notice);
  }

  async function checkForUpdate() {
    if (checking || !navigator.onLine || document.visibilityState === 'hidden') return;
    checking = true;
    try {
      const url = new URL('/', location.origin);
      url.searchParams.set('version-check', String(Date.now()));
      const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) return;
      const markup = await response.text();
      const latest = new DOMParser().parseFromString(markup, 'text/html');
      const currentSignature = assetVersions(document);
      const notes = releaseNotes(latest);
      const remoteSignature = `${assetVersions(latest)}|${notes.join('|')}`;
      const localSignature = `${currentSignature}|${releaseNotes(document).join('|')}`;
      if (remoteSignature && remoteSignature !== localSignature) {
        latestSignature = remoteSignature;
        let dismissedSignature = '';
        try { dismissedSignature = sessionStorage.getItem('fordonsmappen.update-dismissed') || ''; } catch {}
        if (dismissedSignature !== remoteSignature) showUpdateNotice(notes);
      }
    } catch {
      // Update checks are best-effort; offline or transient failures are silent.
    } finally {
      checking = false;
    }
  }

  window.addEventListener('online', checkForUpdate);
  window.addEventListener('focus', checkForUpdate);
  document.addEventListener('visibilitychange', checkForUpdate);
  checkForUpdate();
  window.setInterval(checkForUpdate, 60_000);
})();