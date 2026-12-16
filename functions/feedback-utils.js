export const FEEDBACK_OWNER_UID = 'zvbWFuhMlAfUEds2r8GoDeUC9F62';
export const FEEDBACK_CATEGORIES = new Set(['Problem', 'Förslag', 'Fråga']);
export const FEEDBACK_STATUSES = new Set(['Ny', 'Pågår', 'Besvarad', 'Arkiverad']);
export const MAX_FEEDBACK_LENGTH = 3000;

export function normalizeFeedback(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('Ogiltiga fält.');
  const allowed = new Set(['category', 'message', 'email', 'wantsReply']);
  if (Object.keys(payload).some(key => !allowed.has(key))) throw new TypeError('Okända fält.');
  const category = typeof payload.category === 'string' ? payload.category.trim() : '';
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  const wantsReply = payload.wantsReply === true;
  const submittedEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const email = wantsReply ? submittedEmail : '';
  if (!FEEDBACK_CATEGORIES.has(category)) throw new TypeError('Ogiltig kategori.');
  if (!message || message.length > MAX_FEEDBACK_LENGTH) throw new TypeError('Meddelandet är tomt eller för långt.');
  if (payload.wantsReply !== undefined && typeof payload.wantsReply !== 'boolean') throw new TypeError('Ogiltigt svarsalternativ.');
  if (wantsReply && !email) throw new TypeError('E-postadress krävs när svar önskas.');
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new TypeError('Ogiltig e-postadress.');
  return { category, message, email, wantsReply };
}

export function mayAccessFeedbackInbox(uid) {
  return typeof uid === 'string' && uid === FEEDBACK_OWNER_UID;
}

export function gmailRawMessage({ from, to, subject, body }) {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  const encodedBody = Buffer.from(body, 'utf8').toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
  const lines = [
    `From: Fordonsmappen <${from}>`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodedBody,
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

export function feedbackNoticeContent(inboxUrl) {
  return {
    subject: 'Nytt feedbackärende i Fordonsmappen',
    body: `Ett nytt feedbackärende har kommit in. Öppna feedbackinkorgen: ${inboxUrl}`,
  };
}
