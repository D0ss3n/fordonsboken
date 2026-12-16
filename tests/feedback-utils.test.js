import test from 'node:test';
import assert from 'node:assert/strict';
import { feedbackNoticeContent, gmailRawMessage, mayAccessFeedbackInbox, normalizeFeedback } from '../functions/feedback-utils.js';

test('validates categories, message length, and optional reply email', () => {
  assert.deepEqual(normalizeFeedback({ category: 'Förslag', message: ' Lägg till en funktion ', wantsReply: false }), {
    category: 'Förslag', message: 'Lägg till en funktion', email: '', wantsReply: false,
  });
  assert.equal(normalizeFeedback({ category: 'Problem', message: 'Hej', email: 'person@example.se', wantsReply: false }).email, '');
  assert.throws(() => normalizeFeedback({ category: 'Problem', message: 'Hej', wantsReply: true }), /E-postadress krävs/);
  assert.throws(() => normalizeFeedback({ category: 'Spam', message: 'Hej' }), /kategori/);
  assert.throws(() => normalizeFeedback({ category: 'Fråga', message: 'x'.repeat(3001) }), /för långt/);
  assert.throws(() => normalizeFeedback({ category: 'Fråga', message: 'Hej', extra: 'fält' }), /Okända fält/);
});

test('only the configured owner UID can access feedback inbox', () => {
  assert.equal(mayAccessFeedbackInbox('zvbWFuhMlAfUEds2r8GoDeUC9F62'), true);
  assert.equal(mayAccessFeedbackInbox('some-other-user'), false);
  assert.equal(mayAccessFeedbackInbox(undefined), false);
});

test('email notice includes the inbox link without feedback content', () => {
  const notice = feedbackNoticeContent('https://www.fordonsmappen.se/?feedbackInbox=1');
  const raw = gmailRawMessage({ from: 'carlwilliam.wd@gmail.com', to: 'william@doss.se', ...notice });
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const [headers, encodedBody] = decoded.split('\r\n\r\n');
  const body = Buffer.from(encodedBody.replace(/\s/g, ''), 'base64').toString('utf8');
  assert.match(headers, /To: william@doss\.se/);
  assert.match(body, /https:\/\/www\.fordonsmappen\.se\/\?feedbackInbox=1/);
  assert.doesNotMatch(body, /privat beskrivning från användaren/i);
});
