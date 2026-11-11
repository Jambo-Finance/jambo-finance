import assert from 'node:assert/strict';

// Codes are read only from a captured synthetic message, never a mailbox or a
// product API. The typed email renderer puts the code on its own text line.
export function findCapturedVerificationCode(message) {
  assert.equal(typeof message?.text, 'string', 'CAPTURED_NATIVE_MESSAGE_REQUIRED');
  const matches = [...message.text.matchAll(/^\s*(\d{6})\s*$/gm)];
  assert.equal(matches.length, 1, 'ONE_CAPTURED_NATIVE_VERIFICATION_CODE_REQUIRED');
  return matches[0][1];
}
