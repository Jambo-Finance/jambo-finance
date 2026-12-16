import {
  createZeptoMailFeedbackHandler,
  type ZeptoMailFeedbackBatch,
} from './zeptomail-feedback.js';

type FeedbackQuery = (text: string, values: unknown[]) => Promise<unknown>;

function createZeptoMailFeedbackRecorder(query: FeedbackQuery) {
  return async (batch: ZeptoMailFeedbackBatch): Promise<void> => {
    await query(
      `INSERT INTO public.mail_feedback_receipt
         (agent_key, webhook_request_id, payload_sha256, events)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT DO NOTHING`,
      [batch.agentKey, batch.webhookRequestId, batch.payloadSha256, JSON.stringify(batch.events)],
    );
  };
}

/** Supply an autocommit connection so acknowledgment follows the committed receipt. */
export function createRecordedZeptoMailFeedbackHandler(
  settings: Parameters<typeof createZeptoMailFeedbackHandler>[0],
  query: FeedbackQuery,
  clock = Date.now,
) {
  return createZeptoMailFeedbackHandler(settings, createZeptoMailFeedbackRecorder(query), clock);
}
