/** Local Codex reply feedback. The hook never requests a continuation. */
import {lintEnglishText} from './vale.mjs';

const events = new Set(['Stop', 'SubagentStop']);
const maxInputBytes = 256 * 1024;
const maxReplyLength = 24_000;
const suggestions = {
  'JamboPlainEnglish.RepeatedWords': 'check for a repeated word',
  'JamboPlainEnglish.StockPhrases': 'use a specific phrase',
  'JamboPlainEnglish.Wordiness': 'try a shorter phrase',
};

function reviewReply(event) {
  const reply = event?.last_assistant_message;
  if (!events.has(event?.hook_event_name) || typeof reply !== 'string'
    || !reply.trim() || reply.length > maxReplyLength) return {};

  const report = lintEnglishText(reply, {markdown: true, binary: process.env.JAMBO_VALE_BIN || 'vale'});
  if (!report.executed) return {};

  const hints = new Set();
  for (const {rule, line} of report.findings) {
    const suggestion = rule.startsWith('Harper.') ? 'check grammar and usage' : suggestions[rule];
    if (suggestion) hints.add(`On line ${line}, ${suggestion}.`);
    if (hints.size === 3) break;
  }
  if (!hints.size) return {};

  const author = event.hook_event_name === 'SubagentStop' ? 'subagent' : 'Codex';
  return {systemMessage: `Jambo Finance writing suggestions for the ${author} reply. ${[...hints].join(' ')}`};
}

async function readEvent() {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxInputBytes) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

let result = {};
try {
  result = reviewReply(await readEvent());
} catch {
  // A missing or unsuccessful check must not delay the reply or echo its text.
}
process.stdout.write(JSON.stringify(result) + '\n');
