import 'server-only';

import { z } from 'zod';

const origins = {
  sandbox: 'https://sandbox-api.authenticate.com',
  production: 'https://api-v3.authenticating.com',
} as const;

type AuthenticateEnvironment = keyof typeof origins;
type AuthenticateCredentials = Readonly<{
  environment: AuthenticateEnvironment;
  apiKey: string;
}>;

const paths = {
  createUser: '/user/create',
  submitConsent: '/user/consent',
  fetchRiskScore: '/identity/fetch/risk/score',
  runRiskScore: '/identity/risk/match',
  checkSsn: '/user/v2/verify/ssn',
  getQuiz: '/identity/kba',
  submitQuiz: '/identity/kba-verification',
} as const;

type AuthenticateOperation = keyof typeof paths;
type AuthenticateFailure = 'invalid-configuration' | 'invalid-input' | 'unconfirmed-request'
  | 'http-status' | 'invalid-response';

/** Provider errors may contain taxpayer details. Keep only safe diagnostics. */
export class AuthenticateRequestError extends Error {
  constructor(
    readonly reason: AuthenticateFailure,
    readonly operation?: AuthenticateOperation,
    readonly httpStatus?: number,
  ) {
    super(`Authenticate request failed (${reason}).`);
  }
}

const detail = z.string().trim().min(1).max(256);
const userAccessCode = z.uuidv4();
const userInput = z.strictObject({
  firstName: detail,
  middleName: detail.optional(),
  lastName: detail,
  dateOfBirth: z.iso.date(),
  email: z.email().max(254),
  houseNumber: detail.optional(),
  streetName: detail.optional(),
  city: detail.optional(),
  state: z.string().regex(/^[A-Z]{2}$/).optional(),
  zipCode: z.string().regex(/^\d{5}(?:-\d{4})?$/).optional(),
  ssn: z.string().regex(/^(?:\d{4}|\d{9})$/).optional(),
});

const consentInput = z.strictObject({
  fullName: detail,
  isBackgroundDisclosureAccepted: z.boolean(),
  GLBPurposeAndDPPAPurpose: z.boolean(),
  FCRAPurpose: z.boolean(),
});

const quizAnswersInput = z.strictObject({
  sessionId: detail,
  answers: z.array(z.strictObject({
    questionId: z.int().min(0),
    answerId: z.int().min(0),
  })).min(1).max(20),
});

const association = z.enum(['self', 'household', 'tangled', 'unknown']);
const optionalSuccess = z.literal(true).optional();
const riskScore = z.object({
  success: optionalSuccess,
  address: association.optional(),
  city: association.optional(),
  region: association.optional(),
  country: association.optional(),
  postalCode: association.optional(),
  risk: z.number().min(0).max(1),
});

const quizResponse = z.object({
  success: z.literal(true),
  attemptNumber: z.int().min(1),
  data: z.object({
    IDMSessionId: detail,
    IDMKBAResponse: z.object({
      KBAQuestion: z.array(z.object({
        QuestionId: z.int().min(0),
        Question: z.string().min(1).max(2000),
        Options: z.array(z.object({ id: z.int().min(0), option: z.string().min(1).max(2000) })).min(2).max(20),
      })).min(1).max(20),
    }),
  }),
});

const quizScore = z.object({
  success: z.boolean(),
  correct_answers: z.int().min(0),
  total_questions: z.int().min(1),
}).refine(result => result.correct_answers <= result.total_questions);

const maximumResponseBytes = 131_072;

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maximumResponseBytes) throw new Error('Response exceeded its size limit.');
      text += decoder.decode(part.value, { stream: true });
    }
    signal.throwIfAborted();
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseInput<Schema extends z.ZodType>(operation: AuthenticateOperation, schema: Schema, value: unknown): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AuthenticateRequestError('invalid-input', operation);
  return parsed.data;
}

/** Unmounted transport. A caller owns consent, identity policy and retry decisions. */
export function createAuthenticateClient({ environment, apiKey }: AuthenticateCredentials, request = globalThis.fetch) {
  if ((environment !== 'sandbox' && environment !== 'production')
    || typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(apiKey)) {
    throw new AuthenticateRequestError('invalid-configuration');
  }
  const origin = origins[environment];

  async function post<Schema extends z.ZodType>(operation: AuthenticateOperation, body: object, schema: Schema, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(10_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      deadline.throwIfAborted();
      response = await request(origin + paths[operation], {
        method: 'POST', cache: 'no-store', redirect: 'error', signal: deadline,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new AuthenticateRequestError('unconfirmed-request', operation);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new AuthenticateRequestError('http-status', operation, response.status);
    }
    let data: unknown;
    try {
      data = await readResponse(response, deadline);
    } catch {
      throw new AuthenticateRequestError('invalid-response', operation, response.status);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new AuthenticateRequestError('invalid-response', operation, response.status);
    return { environment, data: parsed.data };
  }

  function user(operation: AuthenticateOperation, candidate: string) {
    return { userAccessCode: parseInput(operation, userAccessCode, candidate) };
  }

  return {
    async createUser(input: z.input<typeof userInput>, signal?: AbortSignal) {
      const { dateOfBirth, ...details } = parseInput('createUser', userInput, input);
      const [year, month, day] = dateOfBirth.split('-');
      return post('createUser', { ...details, dob: `${day}-${month}-${year}`, country: 'USA' },
        z.object({ userAccessCode, success: optionalSuccess }), signal);
    },
    async submitConsent(reference: string, consent: z.input<typeof consentInput>, signal?: AbortSignal) {
      return post('submitConsent', { ...user('submitConsent', reference), ...parseInput('submitConsent', consentInput, consent) },
        z.object({ success: z.literal(true) }), signal);
    },
    async fetchRiskScore(reference: string, signal?: AbortSignal) {
      return post('fetchRiskScore', user('fetchRiskScore', reference), riskScore, signal);
    },
    async runRiskScore(reference: string, signal?: AbortSignal) {
      return post('runRiskScore', user('runRiskScore', reference), riskScore, signal);
    },
    async checkSsn(reference: string, signal?: AbortSignal) {
      return post('checkSsn', user('checkSsn', reference), z.object({ isSSNValid: z.boolean(), success: optionalSuccess }), signal);
    },
    async getQuiz(reference: string, signal?: AbortSignal) {
      return post('getQuiz', user('getQuiz', reference), quizResponse, signal);
    },
    async submitQuiz(reference: string, input: z.input<typeof quizAnswersInput>, signal?: AbortSignal) {
      const { sessionId, answers } = parseInput('submitQuiz', quizAnswersInput, input);
      return post('submitQuiz', {
        ...user('submitQuiz', reference), IDMSessionId: sessionId,
        questionAnswers: answers.map(({ questionId, answerId }) => ({ QuestionId: questionId, AnswerId: answerId })),
      }, quizScore, signal);
    },
  };
}
