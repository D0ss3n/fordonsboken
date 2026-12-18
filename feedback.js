(() => {
  'use strict';

  const OWNER_UID = 'zvbWFuhMlAfUEds2r8GoDeUC9F62';
  const categories = {
    Problem: 'Vad hände? Beskriv gärna vad du gjorde och vad du förväntade dig.',
    Förslag: 'Vad skulle du vilja kunna göra? Beskriv gärna hur det skulle hjälpa dig.',
    Fråga: 'Vad undrar du? Skriv gärna vilken del av Fordonsmappen frågan gäller.',
  };
  const statuses = ['Ny', 'Pågår', 'Besvarad', 'Arkiverad'];
  let busy = false;
  let newFeedbackCount = 0;

  function escapeHtml(value = '') {
    return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function mountFooterLink() {
    const nav = [...document.querySelectorAll('.footer-guides')]
      .find(item => item.querySelector('strong')?.textContent.trim() === 'Hjälp och guider');
    if (!nav || nav.querySelector('[data-feedback-link]')) return;
    const link = document.createElement('a');
    link.href = '/?feedback=1';
    link.textContent = 'Lämna feedback';
    link.dataset.feedbackLink = '';
    nav.append(link);
  }

  function openShell(title, body, className = '') {
    document.querySelector('[data-feedback-overlay]')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'feedback-overlay';
    overlay.dataset.feedbackOverlay = '';
    overlay.innerHTML = `<section class="feedback-dialog ${className}" role="dialog" aria-modal="true" aria-labelledby="feedback-title">
      <button class="feedback-close" type="button" data-feedback-close aria-label="Stäng">×</button>
      <h1 id="feedback-title">${title}</h1>${body}</section>`;
    overlay.addEventListener('click', event => { if (event.target === overlay) overlay.remove(); });
    document.body.append(overlay);
    overlay.querySelector('[data-feedback-close]')?.focus();
    return overlay;
  }

  function mountNewFeedbackNotice() {
    const main = document.querySelector('#app .main');
    if (!main) return;
    let notice = main.querySelector('[data-feedback-new-notice]');
    if (!newFeedbackCount) {
      notice?.remove();
      return;
    }
    if (notice) {
      const count = String(newFeedbackCount);
      const countElement = notice.querySelector('[data-feedback-new-count]');
      if (countElement.textContent !== count) countElement.textContent = count;
      const message = newFeedbackCount === 1 ? 'nytt ärende väntar i inkorgen.' : 'nya ärenden väntar i inkorgen.';
      const messageElement = notice.querySelector('[data-feedback-new-message]');
      if (messageElement.textContent !== message) messageElement.textContent = message;
      return;
    }
    notice = document.createElement('section');
    notice.className = 'feedback-new-notice';
    notice.dataset.feedbackNewNotice = '';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.innerHTML = `<span class="feedback-new-notice-icon" aria-hidden="true">!</span><div class="feedback-new-notice-copy"><strong>Nya feedbackärenden</strong><span><b data-feedback-new-count>${newFeedbackCount}</b> <span data-feedback-new-message>${newFeedbackCount === 1 ? 'nytt ärende väntar' : 'nya ärenden väntar'} i inkorgen.</span></span></div><button class="btn primary" type="button" data-feedback-open-inbox>Öppna inkorgen</button>`;
    const topbar = main.querySelector('.topbar');
    if (topbar) topbar.insertAdjacentElement('afterend', notice);
    else main.prepend(notice);
  }

  function setNewFeedbackCount(items) {
    newFeedbackCount = items.filter(item => item.status === 'Ny').length;
    mountNewFeedbackNotice();
  }

  async function refreshNewFeedbackNotice() {
    const user = window.FordonsmappenFirebase?.currentUser?.();
    if (user?.uid !== OWNER_UID) {
      newFeedbackCount = 0;
      document.querySelector('[data-feedback-new-notice]')?.remove();
      return;
    }
    try {
      const result = await window.FordonsmappenFirebase.listFeedbackInbox();
      setNewFeedbackCount(result.items || []);
    } catch (error) {
      console.warn('Kunde inte kontrollera nya feedbackärenden', error?.code || 'unknown');
    }
  }

  function openForm() {
    const body = `<p>Berätta gärna vad du tycker. Skicka inte känsliga personuppgifter.</p>
      <form data-feedback-form>
        <fieldset class="feedback-categories" data-feedback-categories><legend>Kategori</legend><div class="feedback-category-options">${Object.keys(categories).map((item, index) => `<label><input type="radio" name="category" value="${item}" ${index === 0 ? 'checked' : ''} required><span>${item}</span></label>`).join('')}</div></fieldset>
        <label data-feedback-prompt>${categories.Problem}<textarea name="message" rows="5" maxlength="3000" required></textarea></label>
        <label class="feedback-check"><input type="checkbox" name="wantsReply"> Jag vill gärna få svar</label>
        <label data-feedback-email hidden>E-postadress<input name="email" type="email" maxlength="254" autocomplete="email" placeholder="namn@exempel.se"></label>
        <p class="feedback-contact">Vill du kontakta William direkt? <a href="mailto:william@doss.se">william@doss.se</a></p>
        <p class="feedback-error" data-feedback-error role="alert" hidden></p>
        <button class="btn primary" type="submit">Skicka feedback</button>
      </form>`;
    const overlay = openShell('Lämna feedback', body);
    const form = overlay.querySelector('form');
    const category = form.elements.category;
    const wantsReply = form.elements.wantsReply;
    const emailLabel = form.querySelector('[data-feedback-email]');
    const updateForm = () => {
      form.querySelector('[data-feedback-prompt]').firstChild.textContent = categories[category.value];
      emailLabel.hidden = !wantsReply.checked;
      form.elements.email.required = wantsReply.checked;
    };
    form.querySelector('[data-feedback-categories]').addEventListener('change', updateForm);
    wantsReply.addEventListener('change', updateForm);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const error = form.querySelector('[data-feedback-error]');
      error.hidden = true;
      if (!window.FordonsmappenFirebase?.configured) {
        error.textContent = 'Feedbackformuläret är inte tillgängligt just nu. Kontakta William på william@doss.se.';
        error.hidden = false;
        return;
      }
      busy = true;
      const submit = form.querySelector('[type="submit"]');
      submit.disabled = true;
      submit.textContent = 'Skickar…';
      try {
        await window.FordonsmappenFirebase.submitFeedback({
          category: category.value,
          message: form.elements.message.value,
          wantsReply: wantsReply.checked,
          email: wantsReply.checked ? form.elements.email.value : '',
        });
        overlay.querySelector('.feedback-dialog').innerHTML = `<button class="feedback-close" type="button" data-feedback-close aria-label="Stäng">×</button><h1 id="feedback-title">Feedback skickad</h1><p>Tack för din feedback! Vi har tagit emot den. Om du har bett om svar återkommer vi via e-post.</p><button class="btn primary" type="button" data-feedback-close>Stäng</button>`;
        overlay.querySelector('[data-feedback-close]').addEventListener('click', () => overlay.remove());
      } catch (reason) {
        console.error('Feedback kunde inte skickas', reason);
        error.textContent = reason?.code === 'failed-precondition'
          ? 'Formuläret håller på att konfigureras. Kontakta William direkt på william@doss.se.'
          : 'Det gick inte att skicka just nu. Försök igen senare eller kontakta william@doss.se.';
        error.hidden = false;
        submit.disabled = false;
        submit.textContent = 'Skicka feedback';
      } finally { busy = false; }
    });
  }

  function openInbox() {
    const user = window.FordonsmappenFirebase?.currentUser?.();
    if (user?.uid !== OWNER_UID) {
      const signedIn = Boolean(user);
      const body = signedIn
        ? '<p>Det här kontot har inte behörighet till feedbackinkorgen.</p>'
        : '<p>Logga in med ägarkontot för att öppna inkorgen.</p><button class="btn primary" type="button" data-feedback-login>Logga in</button>';
      const overlay = openShell('Feedbackinkorg', body);
      overlay.querySelector('[data-feedback-login]')?.addEventListener('click', () => {
        overlay.remove();
        document.querySelector('[data-action="open-account"]')?.click();
      });
      return;
    }
    renderInbox();
  }

  async function renderInbox() {
    const overlay = openShell('Feedbackinkorg', '<p>Laddar ärenden…</p>', 'feedback-inbox');
    try {
      const result = await window.FordonsmappenFirebase.listFeedbackInbox();
      const items = result.items || [];
      setNewFeedbackCount(items);
      const list = items.length ? items.map(item => `<article class="feedback-item">
        <header><strong>${escapeHtml(item.category)}</strong><time>${escapeHtml(item.createdAt || '')}</time></header>
        <p class="feedback-message">${escapeHtml(item.message)}</p>
        ${item.email ? `<p>E-post: <a href="mailto:${encodeURIComponent(item.email)}">${escapeHtml(item.email)}</a>${item.wantsReply ? ' · önskar svar' : ''}</p>` : ''}
        <p>Status: <strong>${escapeHtml(item.status)}</strong>${item.archivedAt ? ` · Gallras efter 12 månader (${escapeHtml(item.deleteAfter || '')})` : ''}</p>
        <p class="feedback-mail-status ${item.notificationStatus === 'Skickad' ? 'is-sent' : 'is-failed'}">Notis: ${escapeHtml(item.notificationStatus || 'Okänd')}${item.notificationError ? ` · ${escapeHtml(item.notificationError)}` : ''}</p>
        <div class="feedback-item-actions"><label>Ändra status<select data-feedback-status="${escapeHtml(item.id)}">${statuses.map(status => `<option ${status === item.status ? 'selected' : ''}>${status}</option>`).join('')}</select></label><button class="btn outline" type="button" data-feedback-delete="${escapeHtml(item.id)}">Radera</button></div>
      </article>`).join('') : '<p>Inkorgen är tom.</p>';
      overlay.querySelector('.feedback-dialog').innerHTML = `<button class="feedback-close" type="button" data-feedback-close aria-label="Stäng">×</button><h1 id="feedback-title">Feedbackinkorg</h1><p>Ärenden: ${items.length}. Arkiverade ärenden gallras 12 månader efter arkivering.</p><div class="feedback-list">${list}</div>`;
      overlay.querySelector('[data-feedback-close]').addEventListener('click', () => overlay.remove());
      overlay.querySelectorAll('[data-feedback-status]').forEach(select => select.addEventListener('change', async () => {
        select.disabled = true;
        try { await window.FordonsmappenFirebase.updateFeedbackStatus(select.dataset.feedbackStatus, select.value); await renderInbox(); }
        catch (error) {
          select.disabled = false;
          let message = overlay.querySelector('[data-inbox-error]');
          if (!message) { message = document.createElement('p'); message.className = 'feedback-error'; message.dataset.inboxError = ''; overlay.querySelector('.feedback-dialog').insertBefore(message, overlay.querySelector('.feedback-list')); }
          message.textContent = 'Status kunde inte sparas. Försök igen.';
        }
      }));
      overlay.querySelectorAll('[data-feedback-delete]').forEach(button => button.addEventListener('click', async () => {
        const confirmBox = openShell('Radera feedback?', '<p>Ärendet raderas permanent och kan inte återställas.</p><div class="feedback-actions"><button class="btn outline" data-cancel-delete type="button">Avbryt</button><button class="btn danger" data-confirm-delete type="button">Radera permanent</button></div>');
        confirmBox.querySelector('[data-cancel-delete]').addEventListener('click', () => { confirmBox.remove(); renderInbox(); });
        confirmBox.querySelector('[data-confirm-delete]').addEventListener('click', async () => {
          try { await window.FordonsmappenFirebase.deleteFeedback(button.dataset.feedbackDelete); confirmBox.remove(); await renderInbox(); }
          catch {
            confirmBox.querySelector('.feedback-dialog').insertAdjacentHTML('beforeend', '<p class="feedback-error" role="alert">Ärendet kunde inte raderas. Försök igen.</p>');
          }
        });
      }));
    } catch (error) {
      console.error('Feedbackinkorgen kunde inte laddas', error);
      overlay.querySelector('.feedback-dialog').innerHTML = '<button class="feedback-close" type="button" data-feedback-close aria-label="Stäng">×</button><h1 id="feedback-title">Feedbackinkorg</h1><p role="alert">Inkorgen kunde inte laddas. Kontrollera inloggningen och försök igen.</p>';
      overlay.querySelector('[data-feedback-close]').addEventListener('click', () => overlay.remove());
    }
  }

  document.addEventListener('click', event => {
    const feedbackLink = event.target.closest('[data-feedback-link]');
    if (feedbackLink) { event.preventDefault(); openForm(); }
    if (event.target.closest('[data-feedback-open-inbox]')) openInbox();
  });
  document.addEventListener('click', event => {
    if (event.target.closest('[data-feedback-close]')) document.querySelector('[data-feedback-overlay]')?.remove();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') document.querySelector('[data-feedback-overlay]')?.remove();
  });

  const observer = new MutationObserver(mountFooterLink);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  const noticeObserver = new MutationObserver(mountNewFeedbackNotice);
  noticeObserver.observe(document.documentElement, { childList: true, subtree: true });
  mountFooterLink();
  window.addEventListener('fordonsmappen-auth', () => {
    if (new URLSearchParams(location.search).has('feedbackInbox')) {
      if (!document.querySelector('[data-feedback-overlay]')) openInbox();
    }
    else refreshNewFeedbackNotice();
  });
  window.addEventListener('fordonsmappen-firebase-ready', refreshNewFeedbackNotice);
  if (window.FordonsmappenFirebase?.currentUser?.() && !new URLSearchParams(location.search).has('feedbackInbox')) refreshNewFeedbackNotice();
  if (new URLSearchParams(location.search).has('feedback')) openForm();
  if (new URLSearchParams(location.search).has('feedbackInbox')) {
    if (window.FordonsmappenFirebase?.currentUser?.() && !document.querySelector('[data-feedback-overlay]')) openInbox();
    setTimeout(() => { if (!document.querySelector('[data-feedback-overlay]')) openInbox(); }, 1800);
  }
})();
